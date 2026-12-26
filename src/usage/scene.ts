// Turns what is on screen into sheets: which bars stand where, how tall each person's part is, and which
// quiet stretches fold to a sliver. Values ease toward their targets, so call `step` until it is still.
import { HEIGHT } from "./camera";
import { position, WEEK_LEVEL, type Axis } from "./levels";
import type { Slot } from "./people";
import { bin, usedAround, type Rows } from "./rows";
import { makeBar, type Bar } from "./report";
import type { Usage } from "./store";

export const MAX_SHEETS = 160;
export const MAX_PEOPLE = 8;
/** The fewest quiet bars worth folding, by level. Unused weeks were lost quota, so they never fold. */
const FOLD_AFTER = [6, 3, 4, 3, 3, 3, Infinity];
const NICE_PERCENT = [0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.8, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100];
const NOTHING = 1e-9;

/** What a quiet bar keeps, so the row still reads as time. */
export const SLIVER = 0.012;

export interface Gap {
  /** The first bar in it, and the one after the last. */
  a: number;
  b: number;
  key: string;
  /** It runs up to now. */
  open: boolean;
  off: boolean;
  /** How folded it is, from 0 to 1. */
  folded: number;
  /** The last use before it and the first after. */
  used: [number | null, number | null];
}

interface Cell {
  shown: number[];
  speed: number[];
  lift: number;
  up: number;
}

export interface SheetRow {
  i: number;
  x: number;
  cell: Cell;
}

/** A stretch of bars nothing is known about, to be drawn as such. */
export interface Hole {
  from: number;
  to: number;
  x0: number;
  x1: number;
}

export interface Scene {
  /** Three texels per sheet: four cumulative tops, four more, then x, height off the floor, glow and own height. */
  texels: Float32Array;
  rows: SheetRow[];
  bars: Map<number, Bar>;
  gaps: Gap[];
  holes: Hole[];
  /** The value at the top of a sheet. */
  scale: number;
  /** World distance between neighbouring bars. */
  pitch: number;
  /** A moment's place along the row, from -half to half across the screen. */
  xOf(t: number): number;
  /** Where on screen (0 at the left, 1 at the right) is which moment. */
  timeAt(u: number): number;
  step(input: SceneInput): number;
}

export interface SceneInput {
  axis: Axis;
  data: Usage;
  version: number;
  slots: Slot[];
  slotOf: (who: string) => number;
  end: number;
  span: number;
  follow: boolean;
  half: number;
  only: number | null;
  fold: boolean;
  hot: number | null;
  now: number;
  dt: number;
  calm: boolean;
}

export function niceScale(max: number, unit: Usage["unit"]): number {
  if (unit === "percent") return NICE_PERCENT.find((v) => v >= max * 1.03) ?? 100;
  const want = Math.max(0.01, max * 1.03);
  const power = 10 ** Math.floor(Math.log10(want));
  return [1, 2, 3, 5, 10].map((n) => n * power).find((v) => v >= want) ?? 10 * power;
}

export function makeScene(): Scene {
  const cells = new Map<number, Cell>();
  const eased = new Map<string, number>();
  let level = -1;
  let axisNow: Axis | null = null;
  let people = "";
  let cum = [0, 1];
  let cumAt = 0;
  let gapWidth = 1;
  let first = true;
  let cached: { key: string; amounts: Float64Array } | null = null;
  let version = -1;
  let axis: Axis;
  let view = { end: 0, span: 1, half: 1 };

  const units = (t: number) => {
    const v = position(axis, t) - cumAt;
    const j = Math.max(0, Math.min(cum.length - 2, Math.floor(v)));
    return cum[j] + (v - j) * (cum[j + 1] - cum[j]);
  };

  const scene: Scene = {
    texels: new Float32Array(MAX_SHEETS * 3 * 4),
    rows: [],
    bars: new Map(),
    gaps: [],
    holes: [],
    scale: 100,
    pitch: 0.2,
    xOf(t) {
      const a = units(view.end - view.span);
      const b = units(view.end);
      return (((units(t) - a) / (b - a)) * 2 - 1) * view.half;
    },
    timeAt(raw) {
      const a = units(view.end - view.span);
      const u = a + raw * (units(view.end) - a);
      let j = 0;
      while (j < cum.length - 2 && cum[j + 1] <= u) j++;
      const p = cumAt + j + (u - cum[j]) / (cum[j + 1] - cum[j] || 1);
      const i = Math.floor(p);
      const from = axis.start(i);
      return from + (p - i) * (axis.start(i + 1) - from);
    },
    step(input) {
      const { data, slots, slotOf, end, span, only, half, now, dt, calm } = input;
      const n = slots.length;
      axis = input.axis;
      view = { end, span, half };
      const t0 = end - span;
      const ease = (rate: number) => (calm ? 1 : 1 - Math.exp(-dt * rate));
      const i0 = axis.index(t0);
      const i1 = axis.index(Math.min(end, now) - 1);
      const iz = Math.max(i1, axis.index(end));

      const key = `${input.version}:${axis.level}:${axis.start(i0)}:${i1 - i0}:${n}`;
      if (cached?.key !== key) cached = { key, amounts: bin(data.rows, axis, i0, i1, slotOf, n) };
      const bars = new Map<number, Bar>();
      for (let i = i0; i <= i1; i++) {
        bars.set(i, makeBar(i, axis, [...cached.amounts.subarray((i - i0) * n, (i - i0 + 1) * n)], data.unknown, now));
      }
      scene.bars = bars;
      const value = (bar: Bar) => (only === null ? bar.total : (bar.amounts[only] ?? 0));
      const used = (i: number) => {
        const bar = bars.get(i);
        return !!bar && value(bar) > NOTHING;
      };
      const quiet = (i: number) => !used(i) && (bars.get(i)?.unknown ?? 1) < 0.001;

      // Only a week of a plan has a whole to be a part of. There the empty part is what went unused.
      const whole = axis.level === WEEK_LEVEL && data.unit === "percent";
      scene.scale = axis.level === WEEK_LEVEL && data.unit === "percent" ? 100 : niceScale(Math.max(0, ...[...bars.values()].map(value)), data.unit);

      const who = slots.map((slot) => slot.key).join();
      if (who !== people) {
        people = who;
        cells.clear();
        first = true;
      }
      if (level !== axis.level && axisNow) {
        // A finer or coarser cut starts from the shape that was standing there.
        const old = new Map(cells);
        cells.clear();
        for (let i = i0 - 1; i <= i1 + 1; i++) {
          const o = old.get(axisNow.index((axis.start(i) + axis.start(i + 1)) / 2));
          if (o) cells.set(i, { shown: [...o.shown], speed: o.speed.map(() => 0), lift: 0, up: used(i) ? o.up : 0 });
        }
        first = true;
      }
      level = axis.level;
      axisNow = axis;

      let moving = 0;
      // Quiet stretches fold up. Each remembers how folded it is by the bar that ends it.
      const was = new Map(scene.gaps.map((gap) => [gap.key, gap]));
      const stale = version !== input.version;
      version = input.version;
      let found: Gap[] = [];
      for (let i = i0; i <= i1; i++) {
        if (!quiet(i)) continue;
        let b = i;
        while (b <= i1 && quiet(b)) b++;
        if (b - i >= FOLD_AFTER[level]) {
          const open = b > i1 && input.follow;
          const tail = b > i1 ? (input.follow ? "open" : "cut") : axis.start(b);
          found.push({ a: i, b, key: `${level}:${only}:${tail}`, open, off: !input.fold, folded: 0, used: [null, null] });
        }
        i = b;
      }
      found = found.sort((x, y) => y.b - y.a - (x.b - x.a)).slice(0, 9);
      // One that stopped being quiet unfolds again instead of jumping.
      for (const [name, gap] of was) {
        if (!found.some((g) => g.key === name) && name.startsWith(`${level}:`) && (eased.get(name) ?? 0) > 0.01 && gap.a <= i1 && gap.b >= i0) found.push({ ...gap, off: true });
      }
      let folded = 0;
      let count = 0;
      for (const gap of found) if (!gap.off) [folded, count] = [folded + gap.b - gap.a, count + 1];
      const share = Math.min(0.06, 0.45 / Math.max(1, count));
      const goalWidth = Math.min(FOLD_AFTER[level], (share * (iz - i0 + 1 - folded)) / (1 - count * share));
      if (Number.isFinite(goalWidth)) {
        gapWidth += (goalWidth - gapWidth) * (first ? 1 : ease(9));
        if (Math.abs(goalWidth - gapWidth) < 0.004) gapWidth = goalWidth;
        else moving += 0.1;
      }
      const wide = new Map<number, number>();
      for (const gap of found) {
        const goal = gap.off ? 0 : 1;
        let w = eased.has(gap.key) && !first ? eased.get(gap.key)! : first ? goal : 0;
        w += (goal - w) * ease(8);
        if (Math.abs(goal - w) < 0.003) w = goal;
        moving += Math.abs(goal - w);
        eased.set(gap.key, w);
        gap.folded = w;
        const old = was.get(gap.key);
        gap.used =
          old && old.a === gap.a && !gap.open && !stale
            ? old.used
            : usedAround(data.rows as Rows, axis.start(gap.a), axis.start(gap.b), (name) => (only === null ? slotOf(name) >= 0 : slotOf(name) === only));
        for (let i = gap.a; i < gap.b; i++) wide.set(i, 1 - w + w * Math.min(1, gapWidth / (gap.b - gap.a)));
      }
      if (eased.size > 200) eased.clear();
      scene.gaps = found.sort((x, y) => x.a - y.a);
      first = false;

      cumAt = i0;
      cum = [0];
      for (let i = i0; i <= iz + 1; i++) cum.push(cum[cum.length - 1] + (wide.get(i) ?? 1));
      scene.pitch = (2 * half) / (units(end) - units(t0));

      const hidden = new Set<number>();
      for (const gap of scene.gaps) if (!gap.off) for (let i = gap.a; i < gap.b; i++) hidden.add(i);
      for (const i of cells.keys()) if (i < i0 - 1 || i > i1 + 1) cells.delete(i);

      const rows: SheetRow[] = [];
      const holes: Hole[] = [];
      for (let i = i0; i <= i1; i++) {
        const bar = bars.get(i)!;
        if (bar.noData) {
          const last = holes[holes.length - 1];
          const x1 = scene.xOf(Math.min(bar.to, now));
          if (last && last.to === bar.from) [last.to, last.x1] = [bar.to, x1];
          else holes.push({ from: bar.from, to: bar.to, x0: scene.xOf(bar.from), x1 });
        }
        if (rows.length >= MAX_SHEETS) continue;
        let cell = cells.get(i);
        if (!cell) cells.set(i, (cell = { shown: new Array(MAX_PEOPLE).fill(0), speed: new Array(MAX_PEOPLE).fill(0), lift: 0, up: 0 }));
        const x = scene.xOf((bar.from + bar.to) / 2);
        const goUp = x > -half - 0.02 && !hidden.has(i) && !bar.noData ? 1 : 0;
        moving += Math.abs(goUp - cell.up);
        cell.up += (goUp - cell.up) * ease(7);
        if (Math.abs(goUp - cell.up) < 0.002) cell.up = goUp;
        const lift = input.hot === i ? HEIGHT * 0.2 : 0;
        moving += Math.abs(lift - cell.lift) * 0.5;
        cell.lift += (lift - cell.lift) * ease(16);
        if (Math.abs(lift - cell.lift) < 0.002) cell.lift = lift;
        if (!cell.up) continue;
        const j = rows.length;
        rows.push({ i, x, cell });
        let top = 0;
        for (let k = 0; k < MAX_PEOPLE; k++) {
          const goal = k < n && (only === null || only === k) ? bar.amounts[k] / scene.scale : 0;
          const off = goal - cell.shown[k];
          if (calm) cell.shown[k] = goal;
          else {
            cell.speed[k] += (off * 80 - cell.speed[k] * 16) * dt;
            cell.shown[k] += cell.speed[k] * dt;
            if (Math.abs(off) < 2e-4 && Math.abs(cell.speed[k]) < 2e-3) [cell.shown[k], cell.speed[k]] = [goal, 0];
          }
          moving += calm ? 0 : Math.abs(goal - cell.shown[k]) + Math.abs(cell.speed[k]) * 0.1;
          top += Math.max(0, cell.shown[k]);
          scene.texels[((k < 4 ? 0 : MAX_SHEETS) + j) * 4 + (k % 4)] = top;
        }
        const at = (2 * MAX_SHEETS + j) * 4;
        scene.texels[at] = x;
        scene.texels[at + 1] = cell.lift - (1 - cell.up) * (HEIGHT + 0.75);
        scene.texels[at + 2] = cell.lift * 1.2;
        scene.texels[at + 3] = whole ? 1 : Math.min(1, Math.max(SLIVER, top));
      }
      scene.rows = rows;
      scene.holes = holes;
      return moving;
    },
  };
  return scene;
}
