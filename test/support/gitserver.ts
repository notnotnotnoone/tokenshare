// Serves a local bare repository over git-http-backend, so the real connector sees an ordinary
// HTTP remote. lvh.me resolves to 127.0.0.1, keeping the server on the loopback interface while
// TokenShare still treats it as another computer's address.
import { spawn } from "node:child_process";
import { createServer, get, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

async function healthCheck(host: string, port: number): Promise<boolean> {
  return new Promise((done) => {
    const request = get({ host, port, path: "/health", timeout: 3000 }, (response) => {
      response.resume();
      done(response.statusCode === 200);
    });
    request.on("error", () => done(false));
    request.on("timeout", () => {
      request.destroy();
      done(false);
    });
  });
}

function cgiRequest(
  root: string,
  request: IncomingMessage,
  response: ServerResponse,
  body: Buffer,
): void {
  const url = new URL(request.url ?? "/", "http://git.invalid");
  const headers: Record<string, string> = {};
  const raw = request.headers;
  if (typeof raw["content-type"] === "string") headers.CONTENT_TYPE = raw["content-type"];
  if (typeof raw["content-encoding"] === "string") headers.HTTP_CONTENT_ENCODING = raw["content-encoding"];
  if (typeof raw["git-protocol"] === "string") headers.HTTP_GIT_PROTOCOL = raw["git-protocol"];
  if (typeof raw.accept === "string") headers.HTTP_ACCEPT = raw.accept;
  const child = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: decodeURIComponent(url.pathname),
      REQUEST_METHOD: request.method ?? "GET",
      QUERY_STRING: url.search.replace(/^\?/, ""),
      CONTENT_LENGTH: String(body.length),
      REMOTE_ADDR: "127.0.0.1",
      ...headers,
    },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let failed: Error | null = null;
  child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
  child.on("error", (error) => {
    failed = error;
  });
  child.stdin?.on("error", () => {});
  child.on("close", () => {
    if (failed) {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(`git http-backend failed: ${failed.message}\n${Buffer.concat(err).toString("utf8")}`);
      return;
    }
    const rawOut = Buffer.concat(out);
    let split = rawOut.indexOf("\r\n\r\n");
    let gap = 4;
    if (split < 0) {
      split = rawOut.indexOf("\n\n");
      gap = 2;
    }
    const headerText = (split < 0 ? Buffer.alloc(0) : rawOut.subarray(0, split)).toString("utf8");
    const payload = split < 0 ? rawOut : rawOut.subarray(split + gap);
    let status = 200;
    const responseHeaders: Record<string, string> = {};
    for (const line of headerText.split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (key === "status") {
        const code = Number(value.split(/\s+/)[0]);
        if (Number.isInteger(code) && code >= 100 && code <= 599) status = code;
      } else if (key === "content-type" || key === "cache-control" || key === "pragma" || key === "expires") {
        responseHeaders[key] = value;
      }
    }
    responseHeaders["content-length"] = String(payload.length);
    response.writeHead(status, responseHeaders);
    response.end(payload);
  });
  child.stdin?.end(body);
}

export class GitHttpServer {
  #server: Server | null;
  readonly host: string;
  readonly port: number;
  readonly root: string;

  private constructor(server: Server, host: string, port: number, root: string) {
    this.#server = server;
    this.host = host;
    this.port = port;
    this.root = root;
  }

  static async start(root: string): Promise<GitHttpServer> {
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://git.invalid");
      if (url.pathname === "/health") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => cgiRequest(root, request, response, Buffer.concat(chunks)));
      request.on("error", () => response.destroy());
    });
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", fail);
        done();
      });
    });
    const port = (server.address() as AddressInfo).port;
    let host: string | null = null;
    for (const candidate of ["lvh.me", "localtest.me", "127-0-0-1.nip.io"]) {
      if (await healthCheck(candidate, port)) {
        host = candidate;
        break;
      }
    }
    if (!host) {
      await new Promise<void>((done) => server.close(() => done()));
      throw new Error("No loopback DNS alias (lvh.me) answered; the e2e git remote needs one for a local bare repo");
    }
    return new GitHttpServer(server, host, port, root);
  }

  urlFor(path: string): string {
    return `http://${this.host}:${this.port}/${path.replace(/^\/+/, "")}`;
  }

  async close(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = null;
    await new Promise<void>((done) => {
      try {
        server.close(() => done());
        server.closeAllConnections?.();
      } catch {
        done();
      }
    });
  }
}
