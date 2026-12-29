// The WebGL2 side of the picture: one full-screen ray trace, averaged over a few jittered samples at rest.
import { DEPTH, HEIGHT, type Camera } from "./camera";
import fragment from "./sheets.frag.glsl?raw";
import vertex from "./sheets.vert.glsl?raw";
import { MAX_PEOPLE, MAX_SHEETS, type Scene } from "./scene";
import type { Theme } from "./theme";

/** Samples averaged into a resting picture. */
export const SAMPLES = 24;
/** Where the dates are printed on the floor: half their depth. */
export const PRINT_DEPTH = 0.34;

const UNIFORMS = [
  "R", "J", "Q", "ro", "U", "V", "W", "HALF", "GRAY", "DARK", "COUNT", "PR", "ZM", "Z", "D", "PRINT",
  "TH", "DZ", "HT", "PERSON", "WALL", "FLOOR", "INK", "HOLES", "HOLE",
] as const;

type Uniforms = Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null>;

export interface Picture {
  camera: Camera;
  scene: Pick<Scene, "texels" | "pitch"> & { count: number; holes: { x0: number; x1: number }[] };
  theme: Theme;
  half: number;
  gray: number;
  width: number;
  height: number;
}

export interface Renderer {
  /** False while the shaders are still compiling. Throws if they fail. */
  ready(): boolean;
  /** The words printed on the floor. */
  print(strip: HTMLCanvasElement): void;
  /** Adds one sample (or starts over) at `ratio` device px per CSS px, straight into the canvas. */
  draw(picture: Picture, ratio: number, restart: boolean): void;
  /** Samples in the picture now. */
  samples(): number;
  dispose(): void;
}

/** Throws without WebGL2. `onLost` is called if the context goes away. */
export function createRenderer(canvas: HTMLCanvasElement, onLost: () => void): Renderer {
  const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: true, powerPreference: "high-performance" });
  if (!gl) throw new Error("no webgl2");
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  let disposed = false;
  const lost = () => {
    if (!disposed) onLost();
  };
  canvas.addEventListener("webglcontextlost", lost);

  const program = gl.createProgram()!;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);

  const texture = (unit: number) => {
    const made = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, made);
    return made;
  };
  const data = texture(0);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  const print = texture(1);
  const anisotropy = gl.getExtension("EXT_texture_filter_anisotropic");

  let at: Uniforms | null = null;
  let count = 0;
  const paint = new Float32Array(MAX_PEOPLE * 3);
  const holes = new Float32Array(16);

  /** The nth point of a low-discrepancy sequence, centred on 0. */
  const spread = (n: number, k: number) => ((n * k) % 1) - 0.5;

  return {
    ready() {
      if (at) return true;
      if (parallel && gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR) === false) return false;
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || "link failed");
      at = Object.fromEntries(UNIFORMS.map((name) => [name, gl.getUniformLocation(program, name)])) as Uniforms;
      gl.useProgram(program);
      gl.uniform1i(at.D, 0);
      gl.uniform1i(at.PRINT, 1);
      gl.uniform1i(at.Z, 0);
      return true;
    },
    print(strip) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, print);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, strip);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (anisotropy) gl.texParameterf(gl.TEXTURE_2D, anisotropy.TEXTURE_MAX_ANISOTROPY_EXT, 8);
    },
    draw({ camera, scene, theme, half, gray, width, height }, ratio, restart) {
      if (!at) return;
      const w = Math.max(1, Math.round(width * ratio));
      const h = Math.max(1, Math.round(height * ratio));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        count = 0;
      }
      if (restart) count = 0;
      const n = count;
      gl.viewport(0, 0, w, h);
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, data);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, MAX_SHEETS, 3, 0, gl.RGBA, gl.FLOAT, scene.texels);
      paint.fill(0);
      theme.paint.slice(0, MAX_PEOPLE).forEach((color, i) => paint.set(color, i * 3));
      const shown = scene.holes.slice(-8);
      shown.forEach((hole, i) => holes.set([hole.x0, hole.x1], i * 2));
      gl.uniform2f(at.R, w, h);
      gl.uniform2f(at.J, (n ? spread(n, 0.7549) : 0) + camera.sx * ratio, (n ? spread(n, 0.5698) : 0) + camera.sy * ratio);
      gl.uniform2f(at.Q, spread(n, 0.618) * 2, spread(n, 0.3247) * 2);
      gl.uniform3fv(at.ro, camera.ro);
      gl.uniform3fv(at.U, camera.U);
      gl.uniform3fv(at.V, camera.V);
      gl.uniform3fv(at.W, camera.W);
      gl.uniform1f(at.ZM, camera.zoom);
      gl.uniform1f(at.TH, Math.min(0.06, scene.pitch * 0.153));
      gl.uniform1f(at.DZ, DEPTH);
      gl.uniform1f(at.HT, HEIGHT);
      gl.uniform1f(at.HALF, half);
      gl.uniform1i(at.COUNT, scene.count);
      gl.uniform1f(at.GRAY, gray);
      gl.uniform1f(at.DARK, theme.dark ? 1 : 0);
      gl.uniform4f(at.PR, 0, DEPTH + 0.08 + PRINT_DEPTH, half + 1, PRINT_DEPTH);
      gl.uniform3fv(at.PERSON, paint);
      gl.uniform3fv(at.WALL, theme.wall);
      gl.uniform3fv(at.FLOOR, theme.floor);
      gl.uniform3fv(at.INK, theme.ink);
      gl.uniform1i(at.HOLES, shown.length);
      gl.uniform2fv(at.HOLE, holes);
      if (n) {
        gl.enable(gl.BLEND);
        gl.blendColor(0, 0, 0, 1 / (n + 1));
        gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
      } else gl.disable(gl.BLEND);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      count++;
    },
    samples: () => count,
    dispose: function release() {
      disposed = true;
      // Losing a context while its shader is still compiling freezes the page until the compile ends.
      if (parallel && !at && !gl.isContextLost() && gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR) === false) return void setTimeout(release, 200);
      canvas.removeEventListener("webglcontextlost", lost);
      gl.deleteTexture(data);
      gl.deleteTexture(print);
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
