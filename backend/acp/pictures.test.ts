import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_PICTURE, pictureName, PictureReads, picturesIn, pictureType, readPictureInside } from "./pictures";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const data = PNG.toString("base64");
const update = (fields: Record<string, unknown>) => ({ method: "session/update", params: { update: { toolCallId: "a", ...fields } } });

let dir = "";
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), "ts-pictures-"));
  await fs.mkdir(join(dir, "project"));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe("pictures", () => {
  it("goes by what a file is, not by what it is called", () => {
    expect(pictureType(PNG)).toBe("image/png");
    expect(pictureType(Buffer.from('<?xml version="1.0"?>\n<!-- hi --><svg xmlns="x">'))).toBe("image/svg+xml");
    expect(pictureType(Buffer.from("<html><svg></svg></html>"))).toBeNull();
    expect(pictureType(Buffer.from("root:x:0:0"))).toBeNull();
    expect(pictureName("C:\\a\\..\\shot.png", "image/jpeg")).toBe("shot.jpg");
    expect(pictureName("../../.jpeg", "image/png")).toBe("jpeg.png");
  });

  it("finds a picture once, though a tool reports it in two places", () => {
    const raw = [{ type: "image", source: { type: "base64", data } }];
    const content = [{ type: "content", content: { type: "image", data, mimeType: "image/png" } }];
    expect(picturesIn(raw, content)).toHaveLength(1);
    expect(picturesIn([{ type: "image", data: Buffer.from("not a picture").toString("base64") }])).toEqual([]);
  });

  it("knows which file a step read, though only its start says so", () => {
    const reads = new PictureReads();
    expect(reads.observe(update({ sessionUpdate: "tool_call", kind: "read", locations: [{ path: "/p/a.png" }] }))).toBeNull();
    expect(reads.observe(update({ sessionUpdate: "tool_call_update", status: "completed" }))).toEqual({ path: "/p/a.png", pictures: [] });
    reads.observe(update({ sessionUpdate: "tool_call", kind: "read", locations: [{ path: "/p/a.ts" }] }));
    expect(reads.observe(update({ sessionUpdate: "tool_call_update", status: "completed" }))).toBeNull();
  });

  it("only reads pictures inside the project, whatever leads out of it", async () => {
    const project = join(dir, "project");
    await fs.writeFile(join(project, "in.png"), PNG);
    await fs.writeFile(join(project, "notes.png"), "a password");
    await fs.writeFile(join(dir, "out.png"), PNG);
    await fs.mkdir(join(dir, "elsewhere"));
    await fs.writeFile(join(dir, "elsewhere", "out.png"), PNG);
    await fs.symlink(join(dir, "elsewhere"), join(project, "link"), "junction");
    await fs.writeFile(join(project, "huge.png"), Buffer.concat([PNG, Buffer.alloc(MAX_PICTURE)]));
    expect((await readPictureInside(project, join(project, "in.png")))?.data.equals(PNG)).toBe(true);
    expect((await readPictureInside(project, "in.png"))?.type).toBe("image/png");
    for (const path of ["notes.png", "huge.png", "../out.png", join(dir, "out.png"), join("link", "out.png"), "gone.png", "."]) {
      expect(await readPictureInside(project, path)).toBeNull();
    }
  });
});
