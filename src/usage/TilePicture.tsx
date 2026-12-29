// The board tile's bars as glass: one still picture. It draws when something changes, then sleeps.
import { useEffect, useRef } from "react";
import { clientLog } from "../lib/log";
import { onThemeChange } from "../lib/theme";

const log = clientLog("usage-tile-3d");
import { fitCamera, type Frame } from "./camera";
import { createRenderer, SAMPLES, type Picture, type Renderer } from "./renderer";
import { MAX_PEOPLE, MAX_SHEETS, SLIVER } from "./scene";
import { readTheme } from "./theme";
import type { Summary } from "./tile";

/** Seen from lower and further off than the big chart, since the tile is wide and low. */
const POSE = { azimuth: Math.PI / 2 + 0.46, elevation: 0.14, distance: 46 };
const RISE_MS = 900;

/** Two half hours to a pane: thinner ones can't be told apart at this size. */
export function hourly({ bars }: Pick<Summary, "bars">): Pick<Summary, "bars" | "most"> {
  const pairs = bars.flatMap((bar, i) => {
    const next = bars[i + 1];
    if (i % 2 || !next) return [];
    const amounts = bar.amounts.map((amount, k) => amount + next.amounts[k]);
    return [{ ...bar, to: next.to, amounts, total: bar.total + next.total, noData: bar.noData && next.noData }];
  });
  return { bars: pairs, most: Math.max(0, ...pairs.map((bar) => bar.total)) };
}

/** The sheets for these bars, `t` of the way (0 to 1) up out of the floor. */
export function stillScene({ bars, most }: Pick<Summary, "bars" | "most">, half: number, t: number): Picture["scene"] {
  const texels = new Float32Array(MAX_SHEETS * 3 * 4);
  if (!bars.length) return { texels, count: 0, pitch: 1, holes: [] };
  const pitch = (2 * half) / bars.length;
  const holes: { x0: number; x1: number }[] = [];
  let count = 0;
  bars.forEach((bar, i) => {
    const x = -half + (i + 0.5) * pitch;
    if (bar.noData) {
      const last = holes[holes.length - 1];
      if (last && Math.abs(last.x1 - (x - pitch / 2)) < 1e-6) last.x1 = x + pitch / 2;
      else holes.push({ x0: x - pitch / 2, x1: x + pitch / 2 });
      return;
    }
    const up = 1 - (1 - Math.min(1, Math.max(0, t * 1.6 - (i / bars.length) * 0.6))) ** 3;
    let top = 0;
    for (let k = 0; k < MAX_PEOPLE; k++) {
      top += most > 0 ? (Math.max(0, bar.amounts[k] ?? 0) / most) * up : 0;
      texels[((k < 4 ? 0 : MAX_SHEETS) + count) * 4 + (k % 4)] = top;
    }
    texels.set([x, 0, 0, Math.min(1, Math.max(SLIVER, top))], (2 * MAX_SHEETS + count) * 4);
    count++;
  });
  return { texels, count, holes, pitch };
}

/** `onFail` is called when 3D can't be drawn here. */
export function TilePicture({ shown, onFail }: { shown: Summary; onFail: () => void }) {
  const host = useRef<HTMLSpanElement>(null);
  const latest = useRef(shown);
  const redraw = useRef(() => {});
  const failed = useRef(onFail);
  failed.current = onFail;

  useEffect(() => {
    latest.current = shown;
    redraw.current();
  }, [shown]);

  useEffect(() => {
    const element = host.current!;
    // Its own canvas each time: one that has lost its context can't be used again.
    const canvas = document.createElement("canvas");
    element.append(canvas);
    let renderer: Renderer | null = null;
    let raf = 0;
    let wait = 0;
    let gone = false;
    let restart = true;
    let printed = false;
    let began = 0;
    let themeKey = "";
    let cachedTheme: ReturnType<typeof readTheme> | null = null;
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;

    const fail = () => {
      if (!gone) failed.current();
    };
    const wake = () => {
      if (!raf && !gone) raf = requestAnimationFrame(frame);
    };
    function frame(time: number) {
      raf = 0;
      const [width, height] = [element.clientWidth, element.clientHeight];
      if (gone || !renderer || !width || !height) return;
      try {
        if (!renderer.ready()) {
          wait = window.setTimeout(wake, 60);
          return;
        }
        if (!printed) renderer.print(document.createElement("canvas"));
        printed = true;
        began ||= time;
        const t = calm ? 1 : Math.min(1, (time - began) / RISE_MS);
        const moving = t < 1;
        // A wider tile gets a longer row, so the picture always fills it.
        const half = Math.min(16, Math.max(3.6, (width / height) * 1.5));
        const box: Frame = { width, height, top: 2, bottom: height - 2, half };
        const colors = latest.current.slots.map((slot) => slot.color);
        const nextKey = colors.join(",");
        if (!cachedTheme || nextKey !== themeKey) {
          themeKey = nextKey;
          cachedTheme = readTheme(element, colors);
        }
        renderer.draw(
          { camera: fitCamera(box, [0, 0], POSE), scene: stillScene(hourly(latest.current), half, t), theme: { ...cachedTheme, floor: cachedTheme.wall }, half, gray: 0, width, height },
          Math.min(2, devicePixelRatio || 1),
          restart || moving,
        );
        restart = false;
        if (moving || renderer.samples() < SAMPLES) wake();
      } catch (error) {
        log.warn("Usage tile 3D draw failed", undefined, error);
        fail();
      }
    }
    redraw.current = () => {
      restart = true;
      wake();
    };
    try {
      renderer = createRenderer(canvas, fail);
    } catch (error) {
      log.warn("Usage tile WebGL unavailable", undefined, error);
      fail();
    }
    const resize = new ResizeObserver(() => redraw.current());
    resize.observe(element);
    const stopTheme = onThemeChange(() => {
      cachedTheme = null;
      redraw.current();
    });
    return () => {
      gone = true;
      cancelAnimationFrame(raf);
      clearTimeout(wait);
      resize.disconnect();
      stopTheme();
      redraw.current = () => {};
      renderer?.dispose();
      canvas.remove();
    };
  }, []);

  return <span ref={host} className="usage-tile-glass" aria-hidden="true" />;
}
