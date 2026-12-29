// Everything drawn in 2D: the dates on the floor, the labels over the 3D picture, and the flat view.
import { DEPTH, HEIGHT, project, type Camera, type Frame } from "./camera";
import { clamp } from "./view";
import { DAY, HOUR, MIN, SEC, WEEK, WEEK_LEVEL, type Axis } from "./levels";
import { PRINT_DEPTH } from "./renderer";
import type { Gap, Scene } from "./scene";
import type { Theme } from "./theme";
import { CLOCK, DATE, say, stretchText } from "./words";

const font = (weight: number, size: number) => `${weight} ${size}px "Geist Variable", system-ui, sans-serif`;
/** Where the flat view's plot starts and ends across the screen. */
export const FLAT_LEFT = 46;
export const FLAT_RIGHT = 28;

export interface Shown {
  scene: Scene;
  axis: Axis;
  frame: Frame;
  theme: Theme;
  unit: "percent" | "usd";
  /** Each bar is one whole limit, so what is left of it is drawn too. */
  whole: boolean;
  end: number;
  span: number;
  follow: boolean;
  now: number;
}

const scaleText = (v: number, unit: Shown["unit"]) => (unit === "usd" ? `$${+v.toFixed(2)}` : `${+v.toFixed(3)}%`);

/** The dates along the row, as [place across the screen from 0 to 1, words]. */
export function marks({ scene, axis, frame, end, span }: Shown, room: number): [number, string][] {
  const t0 = end - span;
  // Folded stretches leave more room than the clock says.
  const widest = (2 * frame.half) / scene.pitch;
  const fit = room * Math.min(4, Math.max(1, span / (axis.start(axis.index(t0) + 1) - axis.start(axis.index(t0))) / widest));
  const out: [number, string][] = [];
  if (span > 75 * DAY) {
    const every = Math.ceil(span / (30.4 * DAY) / fit);
    const month = new Date(t0);
    month.setDate(1);
    month.setHours(0, 0, 0, 0);
    for (; month.getTime() <= end; month.setMonth(month.getMonth() + 1)) if (month.getMonth() % every === 0) out.push([month.getTime(), say(month.getTime(), { month: "short" })]);
  } else {
    const steps = [10 * SEC, 30 * SEC, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, WEEK, 2 * WEEK];
    const step = steps.find((s) => span / s <= fit) ?? 2 * WEEK;
    const midnight = new Date(t0);
    midnight.setHours(0, 0, 0, 0);
    if (step < DAY) {
      for (let t = midnight.getTime() + Math.ceil((t0 - midnight.getTime()) / step) * step; t <= end; t += step) {
        const d = new Date(t);
        const clock = d.getHours() || d.getMinutes() || d.getSeconds();
        const text = step < MIN ? say(t, { ...CLOCK, second: "2-digit" }).replace(/\s[AP]M/, "") : clock ? say(t, CLOCK).replace(":00", "") : say(t, span < 9 * DAY ? { weekday: "short", day: "numeric" } : DATE);
        out.push([t, text]);
      }
    } else {
      const days = step / DAY;
      const d = new Date(midnight);
      // Counted from a fixed Monday, so the dates stay put while the view slides.
      while ((Math.round((d.getTime() - new Date(2024, 0, 1).getTime()) / DAY) % days !== 0 || d.getTime() < t0) && d.getTime() <= end) d.setDate(d.getDate() + 1);
      for (; d.getTime() <= end; d.setDate(d.getDate() + days)) out.push([d.getTime(), say(d.getTime(), span < 9 * DAY ? { weekday: "short", day: "numeric" } : DATE)]);
    }
  }
  return out
    .filter(([t]) => !scene.gaps.some((gap) => gap.folded > 0.5 && t > axis.start(gap.a) && t < axis.start(gap.b) - 1))
    .map(([t, text]): [number, string] => [(scene.xOf(t) / frame.half + 1) / 2, text])
    .filter(([u]) => u >= -0.002);
}

/** The strip of dates that lies on the floor in front of the sheets. Only its shape is used. */
export function printFloor(strip: HTMLCanvasElement, shown: Shown): void {
  const { scene, axis, frame, follow } = shown;
  const extent = frame.half + 1;
  const px = 128;
  strip.width = Math.round(extent * 2 * px);
  strip.height = Math.round(PRINT_DEPTH * 2 * px);
  const g = strip.getContext("2d")!;
  g.scale(px, px);
  g.translate(extent, 0);
  g.textBaseline = "middle";
  const size = 0.33;
  g.font = `500 ${size}px "Geist Variable", system-ui, sans-serif`;
  // A date never runs into "Now" or off the end.
  const last = follow ? frame.half - 0.55 : frame.half + 0.6;
  let free = -99;
  for (const [u, text] of marks(shown, 8)) {
    const x = (u * 2 - 1) * frame.half - 0.04;
    if (x + g.measureText(text).width < last && x >= free) {
      g.fillText(text, x, PRINT_DEPTH * 1.3);
      free = x + g.measureText(text).width + 0.25;
    }
  }
  g.lineWidth = 0.035;
  for (const gap of scene.gaps) {
    if (gap.folded <= 0.5) continue;
    const x = (scene.xOf(axis.start(gap.a)) + scene.xOf(axis.start(gap.b))) / 2;
    if (x < -frame.half || x > frame.half - 0.3) continue;
    for (const offset of [-0.06, 0.06]) {
      g.beginPath();
      g.moveTo(x + offset - 0.05, 0.2);
      g.lineTo(x + offset + 0.05, 0.04);
      g.stroke();
    }
  }
  if (follow) {
    g.font = `700 ${size}px "Geist Variable", system-ui, sans-serif`;
    g.textAlign = "center";
    g.fillText("Now", frame.half, PRINT_DEPTH * 1.3);
  }
}

interface Pin {
  /** World span along x. */
  x0: number;
  x1: number;
  title: string;
  text: string;
  alpha: number;
}

function pinsFor({ scene, axis, end, span, now }: Shown): Pin[] {
  const gap = (g: Gap): Pin => ({
    x0: scene.xOf(axis.start(g.a)),
    x1: scene.xOf(axis.start(g.b)),
    title: "Empty",
    text: stretchText(g.used[0], g.open ? null : g.used[1], axis.level, span, now),
    alpha: clamp((g.folded - 0.6) / 0.4, 0, 1),
  });
  const holes = scene.holes.map((hole): Pin => ({
    x0: hole.x0,
    x1: hole.x1,
    title: "No data",
    text: axis.level >= WEEK_LEVEL || hole.to - hole.from > span * 0.6 ? "" : stretchText(hole.from, Math.min(hole.to, end), axis.level, span, now),
    alpha: 1,
  }));
  const wide = (a: Pin) => a.x1 - a.x0;
  return [...scene.gaps.filter((g) => g.folded >= 0.6).sort((a, b) => b.b - b.a - (a.b - a.a)).map(gap), ...holes.sort((a, b) => wide(b) - wide(a))];
}

/** The rest keep their mark on the floor. More than this and the labels hide the picture. */
const MOST_PINS = 2;

/** Labels for the longest folded and unknown stretches, placed so none sits on another. */
function drawPins(g: CanvasRenderingContext2D, shown: Shown, camera: Camera, dim: boolean): void {
  const { frame, theme } = shown;
  const put: [number, number, number][] = [];
  g.textAlign = "center";
  for (const pin of pinsFor(shown)) {
    if (put.length >= MOST_PINS) break;
    const x = (Math.max(-frame.half, pin.x0) + Math.min(frame.half, pin.x1)) / 2;
    if (pin.x1 < -frame.half || pin.x0 > frame.half) continue;
    // Just above what stands around it.
    const near = shown.scene.rows.filter((row) => Math.abs(row.x - x) < 1.2).map((row) => row.cell.shown.reduce((sum, v) => sum + Math.max(0, v), 0));
    const high = HEIGHT * Math.min(1, Math.max(0.2, ...near));
    const top = project(camera, [x, high, -DEPTH], frame);
    const base = project(camera, [x, 0, 0], frame);
    g.font = font(500, 12);
    const w = Math.max(48, g.measureText(pin.text).width);
    // One that would sit on another moves up, or slides along. With no room left it keeps only its mark on the floor.
    const y0 = Math.min(top[1], project(camera, [x, high, DEPTH], frame)[1]) - 34;
    const free = (X: number, Y: number) => Y > frame.top - 26 && X - w / 2 > 8 && X + w / 2 < frame.width - 8 && !put.some((p) => Math.abs(p[0] - X) < (p[2] + w) / 2 + 10 && Math.abs(p[1] - Y) < 33);
    let at: [number, number] | null = null;
    for (const dy of [0, -34, -68]) {
      for (const dx of [0, -w * 0.3, w * 0.3, -w * 0.46, w * 0.46]) {
        if (free(base[0] + dx, y0 + dy)) {
          at = [base[0] + dx, y0 + dy];
          break;
        }
      }
      if (at) break;
    }
    if (!at) continue;
    const [cx, y] = at;
    put.push([cx, y, w]);
    g.globalAlpha = pin.alpha * (dim ? 0.25 : 1);
    g.fillStyle = theme.fg;
    g.font = font(600, 12);
    g.fillText(pin.title, cx, y);
    g.font = font(500, 12);
    g.fillStyle = theme.mu;
    g.fillText(pin.text, cx, y + 15);
    g.fillStyle = theme.fg;
    g.globalAlpha *= 0.4;
    g.fillRect(base[0] - 0.5, y + 21, 1, Math.max(0, base[1] - y - 21));
  }
  g.globalAlpha = 1;
}

/** Over the 3D picture: the scale at the left, the pins, and a mark in the color of whoever is running. */
export function drawOverlay(g: CanvasRenderingContext2D, shown: Shown, camera: Camera, dim: boolean, running: string | null): void {
  const { scene, frame, theme, unit } = shown;
  g.font = font(500, 12);
  g.fillStyle = theme.mu;
  g.textAlign = "right";
  const ends = [0, 1].map((q) => project(camera, [-frame.half - 0.12, HEIGHT * q, DEPTH], frame));
  g.globalAlpha = 0.35;
  g.fillRect(Math.max(38, ends[0][0] - 4) + 5, ends[1][1], 1, ends[0][1] - ends[1][1]);
  g.globalAlpha = 1;
  for (const q of [0, 1]) {
    const p = ends[q];
    g.fillText(scaleText(scene.scale * q, unit), Math.max(38, p[0] - 4), p[1] + 4);
  }
  drawPins(g, shown, camera, dim);
  if (running) {
    const p = project(camera, [frame.half + 0.35, 0, DEPTH], frame);
    g.fillStyle = running;
    g.beginPath();
    g.roundRect(p[0], p[1] - 4, 8, 8, 3);
    g.fill();
  }
}

export function flatX(frame: Frame, x: number): number {
  return FLAT_LEFT + ((x + frame.half) / (2 * frame.half)) * (frame.width - FLAT_LEFT - FLAT_RIGHT);
}

export function drawFlat(g: CanvasRenderingContext2D, shown: Shown, hot: number | null): void {
  const { scene, axis, frame, theme, unit, whole, follow, span, now } = shown;
  const w = frame.width - FLAT_LEFT - FLAT_RIGHT;
  const base = frame.bottom - 26;
  const plot = base - frame.top;
  g.font = font(500, 12);
  for (const q of [0, 0.5, 1]) {
    const y = base - plot * q;
    g.globalAlpha = 0.13;
    g.fillStyle = theme.fg;
    g.fillRect(FLAT_LEFT, y, w, 1);
    g.globalAlpha = 1;
    g.fillStyle = theme.mu;
    g.textAlign = "right";
    g.fillText(scaleText(scene.scale * q, unit), FLAT_LEFT - 6, y + 4);
  }
  const clip = (x: number) => clamp(x, FLAT_LEFT, FLAT_LEFT + w);
  for (const hole of scene.holes) {
    const [a, b] = [clip(flatX(frame, hole.x0)), clip(flatX(frame, hole.x1))];
    if (b - a < 1) continue;
    g.save();
    g.beginPath();
    g.rect(a, base - plot, b - a, plot);
    g.clip();
    g.strokeStyle = theme.fg;
    g.globalAlpha = 0.13;
    g.lineWidth = 2;
    for (let x = a - plot; x < b; x += 9) {
      g.beginPath();
      g.moveTo(x, base);
      g.lineTo(x + plot, base - plot);
      g.stroke();
    }
    g.restore();
    if (b - a > 54) {
      g.textAlign = "center";
      g.fillStyle = theme.fg;
      g.font = font(600, 12);
      g.fillText("No data", (a + b) / 2, base - plot / 2);
    }
  }
  const bw = clamp(((w * scene.pitch) / (2 * frame.half)) * 0.72, 2, 34);
  for (const { i, x: at, cell } of scene.rows) {
    if (cell.up < 0.05) continue;
    const x = flatX(frame, at);
    if (x < FLAT_LEFT - bw) continue;
    let y = base;
    g.globalAlpha = cell.up * (hot === null || hot === i ? 1 : 0.45);
    cell.shown.forEach((v, k) => {
      const h = Math.max(0, v) * plot;
      if (h < 0.2) return;
      y -= h;
      g.fillStyle = theme.people[k];
      g.fillRect(x - bw / 2, y, bw, Math.max(0.6, h - (h > 4 ? 1 : 0)));
    });
    if (whole) {
      g.globalAlpha *= 0.09;
      g.fillStyle = theme.fg;
      g.fillRect(x - bw / 2, base - plot, bw, y - base + plot);
    }
  }
  g.globalAlpha = 1;
  g.textAlign = "left";
  g.fillStyle = theme.fg;
  g.font = font(500, 12);
  let free = -99;
  for (const [u, text] of marks(shown, 8)) {
    const x = FLAT_LEFT + u * w;
    if (x + g.measureText(text).width < FLAT_LEFT + w - (follow ? 24 : -FLAT_RIGHT) && x >= free) {
      g.fillText(text, x, base + 18);
      free = x + g.measureText(text).width + 10;
    }
  }
  for (const gap of scene.gaps) {
    if (gap.folded <= 0.6) continue;
    const a = clip(flatX(frame, scene.xOf(axis.start(gap.a))));
    const b = clip(flatX(frame, scene.xOf(axis.start(gap.b))));
    if (b - a < 12) continue;
    g.globalAlpha = gap.folded * 0.05;
    g.fillStyle = theme.fg;
    g.beginPath();
    g.roundRect(a + 2, base - plot, b - a - 4, plot, 8);
    g.fill();
    g.save();
    g.globalAlpha = gap.folded;
    g.translate((a + b) / 2 + 4, base - 10);
    g.rotate(-Math.PI / 2);
    g.textAlign = "left";
    g.font = font(600, 12);
    g.fillStyle = theme.mu;
    g.fillText("Empty", 0, 0);
    g.font = font(500, 12);
    g.fillText(stretchText(gap.used[0], gap.open ? null : gap.used[1], axis.level, span, now), 42, 0);
    g.restore();
    g.globalAlpha = 1;
  }
  g.fillStyle = theme.fg;
  if (follow) {
    g.font = font(700, 12);
    g.textAlign = "right";
    g.fillText("Now", FLAT_LEFT + w + 8, base + 18);
  }
}
