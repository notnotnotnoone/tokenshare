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
  const resolve = (color: string) => {
    const name = /^var\((--[\w-]+)\)$/.exec(color)?.[1];
    return name ? token(name) : color;
  };
  const people = colors.map(resolve);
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
    // Glass thins a color out, so each sheet takes the middle of its person's two shades. "Nobody's" gray
    // is the empty color, which as glass would pass for an unused part, so it is darkened.
    paint: colors.map((color, i) => {
      const second = color === "var(--dim)" ? "--mu" : `${/^var\((--[\w-]+)\)$/.exec(color)?.[1]}-2`;
      const a = linear(people[i]);
      const b = linear(token(second) || people[i]);
      return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
    }),
  };
}
