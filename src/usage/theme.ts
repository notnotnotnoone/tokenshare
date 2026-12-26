// Reads the app's colors as they are right now, light or dark, and turns them into what WebGL wants.
export type Rgb = [number, number, number];

/** The shader works in linear light and writes with this gamma. */
const GAMMA = 2.05;

export interface Theme {
  dark: boolean;
  fg: string;
  mu: string;
  /** One CSS color per person, in the same order as given. */
  people: string[];
  wall: Rgb;
  floor: Rgb;
  ink: Rgb;
  /** Linear colors of the people, for the sheets. */
  paint: Rgb[];
}

export function readTheme(element: Element, colors: string[]): Theme {
  const style = getComputedStyle(element);
  const token = (name: string) => style.getPropertyValue(name).trim();
  const probe = document.createElement("canvas");
  probe.width = probe.height = 1;
  const g = probe.getContext("2d", { willReadFrequently: true })!;
  const linear = (css: string): Rgb => {
    g.clearRect(0, 0, 1, 1);
    g.fillStyle = css;
    g.fillRect(0, 0, 1, 1);
    const [r, gr, b] = g.getImageData(0, 0, 1, 1).data;
    return [(r / 255) ** GAMMA, (gr / 255) ** GAMMA, (b / 255) ** GAMMA];
  };
  const people = colors.map((color) => color.replace(/var\((--[\w-]+)\)/g, (_, name: string) => token(name)));
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  const wall = linear(token("--wall"));
  return {
    dark,
    fg: token("--fg"),
    mu: token("--mu"),
    people,
    wall,
    floor: wall.map((v) => v * (dark ? 1.25 : 0.97)) as Rgb,
    ink: linear(token("--fg")),
    // Glass thins a color out, so it is made purer first. "Nobody's" gray is the empty color, which as
    // glass would pass for an unused part, so it is darkened.
    paint: colors.map((color, i) => {
      const c = linear(color === "var(--dim)" ? token("--mu") : people[i]);
      const gray = c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11;
      return c.map((v) => Math.min(1, Math.max(0.01, gray + (v - gray) * (dark ? 1.1 : 1.35)))) as Rgb;
    }),
  };
}
