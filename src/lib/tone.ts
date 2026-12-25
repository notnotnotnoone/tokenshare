/** What lies behind the glass, and how much tint it takes to keep text on it readable. */

export type Rgb = [number, number, number];

const MIN_CONTRAST = 4.5;
const COLS = 48;
const ROWS = 32;

const probe = document.createElement("canvas");
probe.width = COLS;
probe.height = ROWS;
const pen = probe.getContext("2d", { willReadFrequently: true })!;
let field: Uint8ClampedArray | null = null;

const listeners = new Set<() => void>();
export function onFieldChange(run: () => void): () => void {
  listeners.add(run);
  return () => listeners.delete(run);
}

const known = new Map<string, Rgb>();

/** Turns any CSS color, including a `var()`, into red, green and blue. */
export function resolve(color: string, on: Element = document.documentElement): Rgb {
  const name = /^var\((--[\w-]+)\)$/.exec(color)?.[1];
  const value = name ? getComputedStyle(on).getPropertyValue(name).trim() : color;
  let rgb = known.get(value);
  if (!rgb) {
    // Reading a pixel back is slow, and this runs for every tile while the board scrolls.
    pen.clearRect(0, 0, 1, 1);
    pen.fillStyle = value;
    pen.fillRect(0, 0, 1, 1);
    const [r, g, b] = pen.getImageData(0, 0, 1, 1).data;
    known.set(value, (rgb = [r, g, b]));
  }
  return rgb;
}

/** Keeps a small blurred copy of the backdrop, which is what frosted glass shows of it. */
export function rememberField(source: HTMLCanvasElement) {
  pen.filter = "blur(1px)";
  pen.drawImage(source, 0, 0, COLS, ROWS);
  pen.filter = "none";
  field = pen.getImageData(0, 0, COLS, ROWS).data;
  for (const run of listeners) run();
}

function fieldAt(x: number, y: number): Rgb {
  if (!field) return resolve("var(--bg)");
  const i = Math.max(0, Math.min(COLS - 1, Math.floor((x / innerWidth) * COLS)));
  const j = Math.max(0, Math.min(ROWS - 1, Math.floor((y / innerHeight) * ROWS)));
  const at = (j * COLS + i) * 4;
  return [field[at], field[at + 1], field[at + 2]];
}

const mix = (over: Rgb, under: Rgb, alpha: number) => over.map((c, i) => c * alpha + under[i] * (1 - alpha)) as Rgb;

function luminance(color: Rgb): number {
  const [r, g, b] = color.map((c) => (c <= 10.3 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: Rgb, b: Rgb): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** The colors behind a box. `tiles` counts the board as well, for glass that floats above it. */
export function behind(area: DOMRect, tiles: boolean): Rgb[] {
  const over = tiles
    ? [...document.querySelectorAll<HTMLElement>(".tile")].map((el) => ({
        box: el.getBoundingClientRect(),
        color: resolve(el.matches(".on, .flood") ? "var(--a)" : "var(--tint)", el),
        alpha: el.matches(".on, .flood") ? 0.85 : Number(el.querySelector<HTMLElement>(":scope > .glass")?.style.getPropertyValue("--clear") || 0.8),
      }))
    : [];
  const found: Rgb[] = [];
  for (let j = 0; j < 3; j++) {
    for (let i = 0; i < 6; i++) {
      const x = area.left + (area.width * (i + 0.5)) / 6;
      const y = area.top + (area.height * (j + 0.5)) / 3;
      let color = fieldAt(x, y);
      for (const { box, color: top, alpha } of over) {
        if (x > box.left && x < box.right && y > box.top && y < box.bottom) color = mix(top, color, alpha);
      }
      found.push(color);
    }
  }
  return found;
}

/** The least tint, from `from` up, that keeps `text` readable over every one of `colors`. */
export function tintFor(text: Rgb, tint: Rgb, colors: Rgb[], from: number): number {
  for (let alpha = from; alpha < 0.96; alpha += 0.02) {
    if (colors.every((c) => contrast(text, mix(tint, c, alpha)) >= MIN_CONTRAST)) return alpha;
  }
  return 0.96;
}
