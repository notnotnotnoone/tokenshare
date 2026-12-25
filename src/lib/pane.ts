import { DISPERSION, IOR, type Optics } from "./glass";

/**
 * Glass over the backdrop only. The backdrop is a still picture, so a tile's view through its edge is
 * worked out once and kept, where a live backdrop filter would work it out again on every frame.
 */

const VERTEX = `attribute vec2 at; void main() { gl_Position = vec4(at, 0., 1.); }`;

const FRAGMENT = `precision highp float;
uniform sampler2D sharp, soft;
uniform vec2 size, origin, view;
uniform float density, radius, bezel, depth;

float outline(vec2 p) {
  vec2 q = abs(p - size / 2.) - size / 2. + radius;
  return length(max(q, 0.)) + min(max(q.x, q.y), 0.) - radius;
}

vec3 frosted(vec2 p) {
  vec3 color = texture2D(soft, (origin + p) / view).rgb;
  return mix(vec3(dot(color, vec3(.2126, .7152, .0722))), color, 1.18);
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, size.y * density - gl_FragCoord.y) / density;
  float inward = -outline(p);
  vec3 color = frosted(p);
  if (inward < bezel) {
    float t = max(inward, .35) / bezel;
    float rest = 1. - t;
    float height = pow(1. - pow(rest, 4.), .25);
    float hit = atan(pow(rest / height, 3.) * depth / bezel);
    float bent = asin(sin(hit) / ${IOR.toFixed(2)});
    float move = min((height + .35) * depth * tan(hit - bent), bezel * 2.2);
    vec2 away = vec2(outline(p - vec2(.5, 0.)) - outline(p + vec2(.5, 0.)), outline(p - vec2(0., .5)) - outline(p + vec2(0., .5)));
    away = away / max(length(away), .001) * move;
    vec3 edge;
    edge.r = texture2D(sharp, (origin + p + away * ${(1 - DISPERSION).toFixed(3)}) / view).r;
    edge.g = texture2D(sharp, (origin + p + away) / view).g;
    edge.b = texture2D(sharp, (origin + p + away * ${(1 + DISPERSION).toFixed(3)}) / view).b;
    color = mix(edge, color, smoothstep(0., 1., t));
  }
  gl_FragColor = vec4(color, 1.);
}`;

let gl: WebGLRenderingContext | null = null;
let program: WebGLProgram | null = null;
let source: HTMLCanvasElement | null = null;
let loaded = false;
let uniforms: Record<string, WebGLUniformLocation | null> = {};

function start(): boolean {
  if (gl && !gl.isContextLost()) return true;
  gl = document.createElement("canvas").getContext("webgl", { alpha: false, preserveDrawingBuffer: true });
  if (!gl) return false;
  program = gl.createProgram();
  for (const [kind, code] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, FRAGMENT],
  ] as const) {
    const shader = gl.createShader(kind)!;
    gl.shaderSource(shader, code);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl = null;
    return false;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const at = gl.getAttribLocation(program, "at");
  gl.enableVertexAttribArray(at);
  gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
  for (const unit of [0, 1]) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, wrap, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  }
  uniforms = Object.fromEntries(["sharp", "soft", "size", "origin", "view", "density", "radius", "bezel", "depth"].map((name) => [name, gl!.getUniformLocation(program!, name)]));
  loaded = false;
  return true;
}

/** Gaussian blur by hand, because WebKit has no canvas filters. The picture is about a hundred pixels wide. */
function blur({ data, width, height }: ImageData, sigma: number) {
  const reach = Math.ceil(sigma * 2.5);
  const weights = Array.from({ length: reach * 2 + 1 }, (_, i) => Math.exp(-((i - reach) ** 2) / (2 * sigma * sigma)));
  const total = weights.reduce((a, b) => a + b);
  for (const [step, across, down, length] of [
    [4, height, width * 4, width],
    [width * 4, width, 4, height],
  ]) {
    const line = new Float32Array(length);
    for (let row = 0; row < across; row++) {
      for (let channel = 0; channel < 3; channel++) {
        const start = row * down + channel;
        for (let i = 0; i < length; i++) {
          let sum = 0;
          for (let k = -reach; k <= reach; k++) sum += data[start + Math.max(0, Math.min(length - 1, i + k)) * step] * weights[k + reach];
          line[i] = sum / total;
        }
        for (let i = 0; i < length; i++) data[start + i * step] = line[i];
      }
    }
  }
}

function load() {
  if (!gl || !program || !source || loaded) return;
  const small = document.createElement("canvas");
  small.width = Math.ceil(innerWidth / 8);
  small.height = Math.ceil(innerHeight / 8);
  const pen = small.getContext("2d", { willReadFrequently: true })!;
  pen.imageSmoothingQuality = "high";
  pen.drawImage(source, 0, 0, small.width, small.height);
  const image = pen.getImageData(0, 0, small.width, small.height);
  blur(image, 2.2);
  pen.putImageData(image, 0, 0);
  [source, small].forEach((image, unit) => {
    gl!.activeTexture(gl!.TEXTURE0 + unit);
    gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.RGB, gl!.RGB, gl!.UNSIGNED_BYTE, image);
  });
  gl.uniform1i(uniforms.sharp, 0);
  gl.uniform1i(uniforms.soft, 1);
  loaded = true;
}

export function setBackdrop(canvas: HTMLCanvasElement) {
  source = canvas;
  loaded = false;
}

/** Draws what `canvas` shows of the backdrop from where it is now. False when there is no WebGL. */
export function drawPane(canvas: HTMLCanvasElement, radius: number, { bezel, depth }: Optics): boolean {
  if (!start() || !gl || !program) return false;
  load();
  const { left, top, bottom } = canvas.getBoundingClientRect();
  if (canvas.width > 1 && (bottom < 0 || top > innerHeight)) return true;
  const [w, h] = [canvas.offsetWidth, canvas.offsetHeight];
  if (!w || !h) return true;
  const density = Math.min(devicePixelRatio, 2);
  const [pw, ph] = [Math.round(w * density), Math.round(h * density)];
  const screen = gl.canvas as HTMLCanvasElement;
  if (screen.width < pw || screen.height < ph) {
    screen.width = Math.max(screen.width, pw);
    screen.height = Math.max(screen.height, ph);
  }
  gl.viewport(0, 0, pw, ph);
  gl.uniform2f(uniforms.size, w, h);
  gl.uniform2f(uniforms.origin, left, top);
  gl.uniform2f(uniforms.view, innerWidth, innerHeight);
  gl.uniform1f(uniforms.density, density);
  gl.uniform1f(uniforms.radius, radius);
  gl.uniform1f(uniforms.bezel, bezel);
  gl.uniform1f(uniforms.depth, depth);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  canvas.getContext("2d")!.drawImage(screen, 0, screen.height - ph, pw, ph, 0, 0, pw, ph);
  return true;
}
