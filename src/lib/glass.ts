/**
 * Liquid glass. Every surface is a signed distance field: the field gives the outline, the way its
 * curved edge bends light, and how neighbouring drops flow into each other.
 */

export interface Shape {
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
}

export interface Optics {
  /** Width of the curved edge, in pixels. */
  bezel: number;
  /** How thick the glass is. Thicker glass throws the background further. */
  depth: number;
  /** Enlarges what lies under the flat part, too. 1 leaves it alone. */
  magnify?: number;
  /** Leaves out the color fringe, which costs two more passes over the whole surface. */
  plain?: boolean;
  /** Only shapes the frost. Tiles bend light in their own canvas, and cards are tinted too deeply to show it. */
  still?: boolean;
}

export const IOR = 1.5;
/** Red bends least and blue most, so the three land slightly apart where the edge is steep. */
export const DISPERSION = 0.14;

const svgNamespace = "http://www.w3.org/2000/svg";
const query = (text: string) => window.matchMedia(text);
export const lessMotion = query("(prefers-reduced-motion: reduce)");

/** Only Chromium runs SVG filters on a backdrop. Elsewhere the glass is frosted but does not bend light. */
const bendsLight = /Chrome\//.test(navigator.userAgent);

/* Shape */

function box(s: Shape, x: number, y: number): number {
  const r = Math.min(s.r, s.w / 2, s.h / 2);
  const dx = Math.abs(x - s.x - s.w / 2) - s.w / 2 + r;
  const dy = Math.abs(y - s.y - s.h / 2) - s.h / 2 + r;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

/** Distance to the outline, negative inside. Shapes closer than about half of `blend` run together. */
function distance(shapes: Shape[], blend: number, x: number, y: number): number {
  let d = box(shapes[0], x, y);
  for (let i = 1; i < shapes.length; i++) {
    const next = box(shapes[i], x, y);
    const h = Math.max(blend - Math.abs(d - next), 0) / blend;
    d = Math.min(d, next) - (h * h * blend) / 4;
  }
  return d;
}

/** Traces the merged outline as an SVG path. The shapes must sit at least `step` inside `w` by `h`. */
export function outline(shapes: Shape[], blend: number, w: number, h: number, step = 2): string {
  const cols = Math.ceil(w / step) + 1;
  const rows = Math.ceil(h / step) + 1;
  const d = new Float32Array(cols * rows);
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) d[j * cols + i] = distance(shapes, blend, i * step, j * step);

  // Each cell contributes a piece running from the side where the outline leaves to the side where it enters.
  const next = new Map<number, number>();
  for (let j = 0; j < rows - 1; j++) {
    for (let i = 0; i < cols - 1; i++) {
      const at = j * cols + i;
      const corners = [at, at + 1, at + cols + 1, at + cols];
      const sides = [at * 2, (at + 1) * 2 + 1, (at + cols) * 2, at * 2 + 1];
      const inside = corners.map((c) => d[c] < 0);
      for (let s = 0; s < 4; s++) {
        if (!inside[s] || inside[(s + 1) % 4]) continue;
        for (let e = 1; e < 4; e++) {
          const side = (s + e) % 4;
          if (!inside[side] && inside[(side + 1) % 4]) {
            next.set(sides[s], sides[side]);
            break;
          }
        }
      }
    }
  }

  const point = (side: number) => {
    const at = side >> 1;
    const down = side & 1;
    const [a, b] = [d[at], d[at + (down ? cols : 1)]];
    const t = a / (a - b);
    return `${(((at % cols) + (down ? 0 : t)) * step).toFixed(2)} ${((Math.floor(at / cols) + (down ? t : 0)) * step).toFixed(2)}`;
  };

  let path = "";
  while (next.size) {
    const [start] = next.keys();
    let side: number | undefined = start;
    let command = "M";
    while (side !== undefined && next.has(side)) {
      path += command + point(side);
      command = "L";
      const following: number = next.get(side)!;
      next.delete(side);
      side = following;
    }
    path += "Z";
  }
  return path;
}

/* Optics */

interface Lens {
  /** Red and green hold the sideways shift, blue marks the curved edge. */
  map: string;
  /** Opaque over the flat part and clear at the edge, so the frost stops where the bending starts. */
  frost: string;
  scale: number;
}

const canvas = document.createElement("canvas");
const pen = canvas.getContext("2d", { willReadFrequently: true })!;

/**
 * Follows one ray per pixel through a rounded edge. Snell's law gives the angle inside the glass, and
 * the thickness under that point gives how far the ray has moved by the time it reaches the background.
 */
function grind(shapes: Shape[], blend: number, w: number, h: number, { bezel, depth, magnify = 1 }: Optics, res: number): Lens {
  const cols = Math.max(1, Math.round(w / res));
  const rows = Math.max(1, Math.round(h / res));
  const shift = new Float32Array(cols * rows * 2);
  const flat = new Float32Array(cols * rows);
  let most = 0.001;

  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const at = j * cols + i;
      const x = ((i + 0.5) * w) / cols;
      const y = ((j + 0.5) * h) / rows;
      const inward = -distance(shapes, blend, x, y);
      let sx = (w / 2 - x) * (1 - 1 / magnify);
      let sy = (h / 2 - y) * (1 - 1 / magnify);
      if (inward >= bezel) {
        flat[at] = 1;
      } else if (inward > -2) {
        const t = Math.max(inward, 0.35) / bezel;
        const rest = 1 - t;
        // A squircle edge: steep at the rim and level with the flat part, with no visible join.
        const height = (1 - rest ** 4) ** 0.25;
        const slope = ((rest ** 3 / height ** 3) * depth) / bezel;
        const hit = Math.atan(slope);
        const bent = Math.asin(Math.sin(hit) / IOR);
        const move = Math.min(height * depth * Math.tan(hit - bent) + depth * 0.35 * Math.tan(hit - bent), bezel * 2.2);
        const gx = distance(shapes, blend, x - 0.5, y) - distance(shapes, blend, x + 0.5, y);
        const gy = distance(shapes, blend, x, y - 0.5) - distance(shapes, blend, x, y + 0.5);
        const length = Math.hypot(gx, gy) || 1;
        sx += (gx / length) * move;
        sy += (gy / length) * move;
        flat[at] = t * t * (3 - 2 * t);
      }
      shift[at * 2] = sx;
      shift[at * 2 + 1] = sy;
      most = Math.max(most, Math.abs(sx), Math.abs(sy));
    }
  }

  canvas.width = cols;
  canvas.height = rows;
  const paint = (color: (at: number, into: Uint8ClampedArray) => void) => {
    const image = pen.createImageData(cols, rows);
    for (let at = 0; at < cols * rows; at++) color(at, image.data);
    pen.putImageData(image, 0, 0);
    return canvas.toDataURL();
  };
  return {
    map: paint((at, into) => {
      into[at * 4] = 127.5 + (shift[at * 2] / most) * 127.5;
      into[at * 4 + 1] = 127.5 + (shift[at * 2 + 1] / most) * 127.5;
      into[at * 4 + 2] = 255 - flat[at] * 255;
      into[at * 4 + 3] = 255;
    }),
    frost: paint((at, into) => {
      into[at * 4 + 3] = flat[at] * 255;
    }),
    scale: most * 2,
  };
}

let shelf: SVGSVGElement | undefined;
let made = 0;

/** One backdrop filter, with the three colors bent by different amounts and added back together. */
class Filter {
  readonly id = `lens-${++made}`;
  private readonly root = document.createElementNS(svgNamespace, "filter");
  private readonly image: Element;
  private readonly bends: Element[];

  constructor(plain = false) {
    if (!shelf) {
      shelf = document.createElementNS(svgNamespace, "svg");
      shelf.setAttribute("width", "0");
      shelf.setAttribute("height", "0");
      shelf.setAttribute("aria-hidden", "true");
      shelf.style.position = "absolute";
      document.body.append(shelf);
    }
    const only = (row: number) => [0, 1, 2].map((r) => (r === row ? [0, 1, 2].map((c) => +(c === row)).join(" ") : "0 0 0") + " 0 0").join(" ") + " 0 0 0 1 0";
    this.root.id = this.id;
    this.root.setAttribute("filterUnits", "userSpaceOnUse");
    this.root.setAttribute("color-interpolation-filters", "sRGB");
    const bend = (c: number) => `<feDisplacementMap in="SourceGraphic" in2="map" xChannelSelector="R" yChannelSelector="G" result="d${c}"/>`;
    const split = [0, 1, 2].map((c) => `${bend(c)}<feColorMatrix in="d${c}" values="${only(c)}" result="c${c}"/>`).join("");
    this.root.innerHTML = `<feImage preserveAspectRatio="none" result="map"/>${
      plain
        ? bend(1)
        : `${split}<feBlend in="c0" in2="c1" mode="screen" result="c01"/><feBlend in="c01" in2="c2" mode="screen"/><feGaussianBlur stdDeviation="0.35"/>`
    }`;
    this.image = this.root.querySelector("feImage")!;
    this.bends = [...this.root.querySelectorAll("feDisplacementMap")];
    shelf.append(this.root);
  }

  set(lens: Lens, w: number, h: number) {
    for (const el of [this.root, this.image]) {
      for (const [name, value] of Object.entries({ x: 0, y: 0, width: w, height: h })) el.setAttribute(name, String(value));
    }
    this.image.setAttribute("href", lens.map);
    this.bends.forEach((bend, c) => bend.setAttribute("scale", (lens.scale * (1 + (this.bends.length > 1 ? c - 1 : 0) * DISPERSION)).toFixed(2)));
  }

  remove() {
    this.root.remove();
  }
}

/** Fits a lens to an element made of a `.lens` and a `.frost` layer. */
export class Fitted {
  private readonly filter: Filter | null;
  private last = "";

  constructor(
    private readonly el: HTMLElement,
    private readonly optics: Optics,
  ) {
    this.filter = bendsLight && !optics.still ? new Filter(optics.plain) : null;
  }

  fit(shapes: Shape[], blend: number, w: number, h: number, res = 1) {
    if (!(this.filter || this.optics.still) || w < 2 || h < 2) return;
    const key = JSON.stringify([shapes, w, h, res]);
    if (key === this.last) return;
    this.last = key;
    const lens = grind(shapes, blend, w, h, this.optics, res);
    if (this.filter) {
      this.filter.set(lens, w, h);
      this.el.style.setProperty("--lens", `url(#${this.filter.id})`);
    }
    this.el.style.setProperty("--frost-mask", `url(${lens.frost})`);
  }

  remove() {
    this.filter?.remove();
  }
}

/* Motion */

type Step = (seconds: number) => boolean;
const steps = new Set<Step>();
let last = 0;

function frame(time: number) {
  const seconds = Math.min((time - last) / 1000, 1 / 30);
  last = time;
  for (const step of [...steps]) if (!step(seconds)) steps.delete(step);
  if (steps.size) requestAnimationFrame(frame);
}

/** Calls `step` every frame until it returns false. Nothing runs while the board is still. */
export function animate(step: Step) {
  if (!steps.size) {
    last = performance.now();
    requestAnimationFrame(frame);
  }
  steps.add(step);
}

/** A damped spring. It can be given a new target at any moment and carries its speed over. */
export class Spring {
  speed = 0;
  target: number;

  constructor(
    public value: number,
    private readonly response = 0.32,
    private readonly damping = 1,
  ) {
    this.target = value;
  }

  jump(value: number) {
    this.value = this.target = value;
    this.speed = 0;
  }

  /** Returns whether it is still moving. */
  step(seconds: number, still = 0.01): boolean {
    if (lessMotion.matches) this.jump(this.target);
    const stiffness = (2 * Math.PI / this.response) ** 2;
    const drag = (4 * Math.PI * this.damping) / this.response;
    for (let i = 0; i < 4; i++) {
      this.speed += ((this.target - this.value) * stiffness - this.speed * drag) * (seconds / 4);
      this.value += this.speed * (seconds / 4);
    }
    if (Math.abs(this.target - this.value) < still && Math.abs(this.speed) < still * 20) {
      this.jump(this.target);
      return false;
    }
    return true;
  }
}

/** Squash and stretch for one element, keeping its area. */
class Gel {
  private readonly wide = new Spring(1, 0.34, 0.5);
  private readonly tall = new Spring(1, 0.34, 0.5);
  private readonly dx = new Spring(0, 0.34, 0.6);
  private readonly dy = new Spring(0, 0.34, 0.6);

  constructor(private readonly el: HTMLElement) {}

  /** `x` and `y` are how far the pointer has pulled, in pixels. */
  pull(x: number, y: number, swell = 0) {
    const { offsetWidth: w, offsetHeight: h } = this.el;
    const soft = (pull: number, size: number) => (pull * size * 0.3) / (size + 0.3 * Math.abs(pull)) / 2.4;
    this.dx.target = soft(x, 40);
    this.dy.target = soft(y, 40);
    const stretch = Math.max(-0.12, Math.min(0.12, (Math.abs(this.dx.target) - Math.abs(this.dy.target)) / 60));
    // The same few pixels on every size, so a wide button does not balloon.
    this.wide.target = (1 + stretch * Math.min(1, 80 / w)) * (1 + swell / w);
    this.tall.target = (1 - stretch) * (1 + swell / h);
    this.run();
  }

  /** A push from something that has just moved, such as the quota marker. */
  push(speed: number) {
    const amount = Math.max(-3.4, Math.min(3.4, speed));
    this.wide.speed += Math.abs(amount);
    this.tall.speed -= Math.abs(amount) * 0.55;
    this.run();
  }

  private run() {
    if (!lessMotion.matches) animate(this.step);
  }

  private readonly step = (seconds: number) => {
    const moving = [this.wide.step(seconds, 0.0008), this.tall.step(seconds, 0.0008), this.dx.step(seconds), this.dy.step(seconds)].some(Boolean);
    this.el.style.scale = moving || this.wide.value !== 1 ? `${this.wide.value.toFixed(4)} ${this.tall.value.toFixed(4)}` : "";
    this.el.style.translate = moving || this.dx.value ? `${this.dx.value.toFixed(2)}px ${this.dy.value.toFixed(2)}px` : "";
    return moving && this.el.isConnected;
  };
}

const gels = new WeakMap<Element, Gel>();
export function gel(el: HTMLElement): Gel {
  let found = gels.get(el);
  if (!found) gels.set(el, (found = new Gel(el)));
  return found;
}

/* Light */

const LIT = ".light, .rim, .btn, .go, .card, .slab, .avatar, .timeline > div";
const PRESSABLE = ".btn, .go, .switch, .who button, .options button, .seg button";
const REACH = 220;

/** Moves the highlight on every rim near the pointer, and lets anything pressed give like gel. */
export function startGlass(): () => void {
  const stop = new AbortController();
  const listen = <K extends keyof WindowEventMap>(name: K, run: (event: WindowEventMap[K]) => void) => window.addEventListener(name, run, { signal: stop.signal, passive: true });

  const near = new Set<HTMLElement>();
  const lamp = (el: HTMLElement, x: number, y: number) => {
    const gradient = el.querySelector(":scope.rim radialGradient");
    gradient?.setAttribute("cx", String(x));
    gradient?.setAttribute("cy", String(y));
  };
  let at: { x: number; y: number } | null = null;
  let queued = false;
  const shine = () => {
    queued = false;
    const found: [HTMLElement, DOMRect][] = [];
    if (at) {
      // An open sheet takes the light with it. The board behind it is out of reach.
      for (const el of (document.querySelector("dialog[open]") ?? document).querySelectorAll<HTMLElement>(LIT)) {
        const b = el.getBoundingClientRect();
        const away = Math.hypot(Math.max(b.left - at.x, 0, at.x - b.right), Math.max(b.top - at.y, 0, at.y - b.bottom));
        if (away < REACH) found.push([el, b]);
      }
    }
    const still = new Set(found.map(([el]) => el));
    for (const el of near) {
      if (still.has(el)) continue;
      el.style.removeProperty("--lx");
      el.style.removeProperty("--ly");
      lamp(el, -300, -300);
      near.delete(el);
    }
    for (const [el, b] of found) {
      el.style.setProperty("--lx", `${Math.round(at!.x - b.left)}px`);
      el.style.setProperty("--ly", `${Math.round(at!.y - b.top)}px`);
      lamp(el, at!.x - b.left, at!.y - b.top);
      near.add(el);
    }
  };
  const relight = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(shine);
  };

  let held: { el: HTMLElement; x: number; y: number } | null = null;
  listen("pointermove", (event) => {
    at = { x: event.clientX, y: event.clientY };
    relight();
    if (held) gel(held.el).pull(event.clientX - held.x, event.clientY - held.y, 3);
  });
  document.documentElement.addEventListener("pointerleave", () => ((at = null), relight()), { signal: stop.signal });
  listen("pointerdown", (event) => {
    const el = event.target instanceof Element ? event.target.closest<HTMLElement>(PRESSABLE) : null;
    if (!el || el.matches(":disabled")) return;
    held = { el, x: event.clientX, y: event.clientY };
    gel(el).pull(0, 0, 3);
  });
  const release = () => {
    if (held) gel(held.el).pull(0, 0);
    held = null;
  };
  listen("pointerup", release);
  listen("pointercancel", release);
  listen("blur", release);
  return () => stop.abort();
}
