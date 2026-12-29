// The chart itself: two canvases, the loop that moves them, and the mouse, touch and keys.
// It only draws while something is moving. When all is still it sleeps until time has visibly passed.
import { isFriend, type ActivityFilter } from "../lib/history";
import { clientLog } from "../lib/log";
import { onThemeChange } from "../lib/theme";

const log = clientLog("usage-chart");
import { DEPTH, fitCamera, HEIGHT, project, ray, type Camera, type Frame, type Vec } from "./camera";
import { drawFlat, drawOverlay, flatX, FLAT_LEFT, FLAT_RIGHT, printFloor, type Shown } from "./draw";
import { DAY, HOUR, HOUR_LEVEL, makeAxis, pickLevel, WEEK_LEVEL, YEAR, type Axis } from "./levels";
import { makeSlots, OTHERS, slotLookup, type Slot } from "./people";
import { createRenderer, SAMPLES, type Renderer } from "./renderer";
import { wholeWeeks, barAt as loadBar, card, headline, isStale, shares, status, type Card, type Headline } from "./report";
import { sums } from "./rows";
import { makeScene, MAX_SHEETS } from "./scene";
import type { Usage } from "./store";
import { readTheme, type Theme } from "./theme";
import { arrived, clamp, glide, makeView, settle, zoom, type View } from "./view";
import { DATE, CLOCK, say } from "./words";

export const RANGES: [name: string, span: number][] = [
  ["Year", YEAR],
  ["Month", 30 * DAY],
  ["Week", 7 * DAY],
  ["Day", DAY],
  ["Hour", HOUR],
];

const HALF = 4.6;

export interface ChartState {
  headline: Headline;
  status: { title: string; line: string; stale: boolean };
  range: string;
  /** Which range button matches what is on screen, or -1. */
  active: number;
  people: (Slot & { share: number; off: boolean })[];
  follow: boolean;
  flat: boolean;
  /** 3D can be offered. */
  canDraw3d: boolean;
  fold: boolean;
  card: Card | null;
}

export interface ChartOptions {
  host: HTMLElement;
  card: () => HTMLElement | null;
  /** The height taken at the top and bottom of the host by the words and buttons. */
  insets: () => { top: number; bottom: number };
  /** The elements whose size `insets` depends on. */
  watch: HTMLElement[];
  onState: (state: ChartState) => void;
  /** Exact rows are needed for this stretch, or none with null. */
  onWant: (span: [number, number] | null) => void;
  onOpen: (filter: Omit<ActivityFilter, "providerId">) => void;
}

export interface Chart {
  setData(data: Usage, version: number): void;
  range(span: number): void;
  now(): void;
  zoom(factor: number): void;
  fold(on: boolean): void;
  flat(on: boolean): void;
  only(key: string): void;
  /** Puts the card beside its bar, once it has its new content. */
  placeCard(): void;
  dispose(): void;
}

function firstSpan(since: number | null, now: number): number {
  const known = since === null ? YEAR : now - since;
  return known < DAY ? DAY : known < 7 * DAY ? 7 * DAY : known < 30 * DAY ? 30 * DAY : YEAR;
}

export function createChart({ host, card: cardElement, insets, watch, onState, onWant, onOpen }: ChartOptions): Chart {
  const picture = document.createElement("canvas");
  picture.setAttribute("aria-hidden", "true");
  const canvas = document.createElement("canvas");
  canvas.className = "usage-canvas";
  canvas.tabIndex = 0;
  // The arrows are the chart's own, so a screen reader has to hand them through.
  canvas.setAttribute("role", "application");
  canvas.setAttribute("aria-label", "Usage over time by person. Arrows pick a bar, plus and minus zoom, Enter shows its turns.");
  host.append(picture, canvas);
  const g = canvas.getContext("2d")!;
  const strip = document.createElement("canvas");

  const calmQuery = matchMedia("(prefers-reduced-motion: reduce)");
  let calm = calmQuery.matches;

  let data: Usage | null = null;
  let version = 0;
  let slots: Slot[] = [];
  let slotOf: (who: string) => number = () => -1;
  let theme: Theme | null = null;
  let view: View | null = null;
  const scene = makeScene();
  const axes = new Map<string, Axis>();
  let only: string | null = null;
  let fold = true;
  // Flat is easier to read. The glass one is there for who wants it.
  let flat = true;
  /** The bar under the pointer or picked with the keys, and the person in it. */
  let hot: number | null = null;
  let part = -1;
  let pinned = false;
  let camera: Camera | null = null;
  let renderer: Renderer | null = null;
  let size = { width: 0, height: 0 };
  let frameBox: Frame = { width: 0, height: 0, top: 0, bottom: 0, half: HALF };

  let dirty = true;
  let gray = 0;
  let wasStale = false;
  const tilt: [number, number] = [0, 0];
  let pointer: [number, number] = [0, 0];
  let still = 0;
  let quality = 1;
  let slow = 16;
  let drawn = { end: 0, span: 1 };
  let raf = 0;
  let sleep = 0;
  let last = 0;
  let disposed = false;
  let drawFailed = false;
  let sent = "";
  let lastWant = "";

  try {
    renderer = createRenderer(picture, () => {
      log.warn("Usage chart WebGL context lost, falling back to 2D");
      renderer?.dispose();
      renderer = null;
      setFlat(true);
    });
  } catch (error) {
    log.warn("Usage chart WebGL unavailable, using 2D", undefined, error);
    flat = true;
  }

  const axisFor = (level: number, now: number) => {
    // Calendar bars are made once and again each day. Even ones are cheap to remake.
    const key = `${level}:${data?.weekEndsAt ?? null}:${Math.floor(now / DAY)}`;
    let axis = axes.get(key);
    if (!axis) axes.set(key, (axis = makeAxis(level, data?.weekEndsAt ?? null, now)));
    return axis;
  };
  const levelNow = () => (view ? pickLevel(view.span) : WEEK_LEVEL);
  const onlyIndex = () => {
    const i = slots.findIndex((slot) => slot.key === only);
    return i < 0 ? null : i;
  };

  function wake(changed = true) {
    if (changed) dirty = true;
    clearTimeout(sleep);
    if (!raf && !disposed && !document.hidden) raf = requestAnimationFrame(frame);
  }

  function measure() {
    size = { width: host.clientWidth, height: host.clientHeight };
    const { top, bottom } = insets();
    const ratio = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(size.width * ratio);
    canvas.height = Math.round(size.height * ratio);
    frameBox = { ...size, top: top + 36, bottom: size.height - bottom - 26, half: HALF };
    wake();
  }

  function setFlat(on: boolean) {
    flat = on || !renderer;
    picture.style.visibility = flat ? "hidden" : "";
    last = 0;
    pick(null);
    wake();
  }

  function retheme() {
    theme = readTheme(host, slots.map((slot) => slot.color));
    wake();
  }

  function pick(i: number | null, k = -1) {
    if (i === hot && k === part) return;
    hot = i;
    part = k;
    if (i === null) pinned = false;
    wake();
  }

  function shownNow(now: number): Shown {
    const v = view!;
    return { scene, axis: axisFor(levelNow(), now), frame: frameBox, theme: theme!, unit: data!.unit, whole: wholeWeeks(data!, levelNow()), end: v.end, span: v.span, follow: v.follow, now };
  }

  /** Moves everything on by `dt` seconds and says how much is still moving. */
  function advance(dt: number, now: number): number {
    glide(view!, dt, now, calm);
    const level = levelNow();
    let moving = scene.step({ axis: axisFor(level, now), data: data!, version, slots, slotOf, end: view!.end, span: view!.span, follow: view!.follow, half: HALF, only: onlyIndex(), fold, hot, now, dt, calm });
    const stale = isStale(data!.readAt, now);
    const goal = stale ? 0.82 : 0;
    gray += (goal - gray) * (calm ? 1 : 1 - Math.exp(-dt * 4));
    if (Math.abs(goal - gray) < 0.003) gray = goal;
    moving += Math.abs(goal - gray);
    const k = calm ? 1 : 1 - Math.exp(-dt * 6);
    for (const i of [0, 1] as const) {
      tilt[i] += (pointer[i] - tilt[i]) * k;
      if (Math.abs(pointer[i] - tilt[i]) < 0.002) tilt[i] = pointer[i];
      moving += Math.abs(pointer[i] - tilt[i]);
    }
    if (stale !== wasStale) dirty = true;
    wasStale = stale;
    return moving;
  }

  function want() {
    const v = view!;
    // Bars finer than an hour need exact rows. They are asked for where the view is heading.
    const span: [number, number] | null = pickLevel(v.toSpan) < HOUR_LEVEL ? [v.toEnd - v.toSpan * 1.5, v.toEnd + v.toSpan * 0.5] : null;
    const key = span ? `${Math.floor(span[0] / HOUR)}:${Math.floor(span[1] / HOUR)}` : "";
    if (key !== lastWant) onWant(span);
    lastWant = key;
  }

  function frame(time: number) {
    raf = 0;
    if (disposed || drawFailed || !data || !view || !theme || !size.width || !size.height) return;
    const raw = last ? time - last : 0;
    last = time;
    const now = Date.now();
    const moving = advance(Math.min(0.033, raw / 1000), now);
    want();
    const slid = (Math.abs(view.end - drawn.end) / view.span) * size.width > 0.4 || view.span !== drawn.span;
    const changed = dirty || moving > 0.004 || slid;
    const shown = shownNow(now);
    let waiting = false;
    try {
      waiting = !flat && !renderer!.ready();
      const ratio = Math.min(2, devicePixelRatio || 1);
      g.setTransform(ratio, 0, 0, ratio, 0, 0);
      g.clearRect(0, 0, size.width, size.height);
      if (!flat && !waiting) {
        const r = renderer!;
        camera = fitCamera(frameBox, tilt);
        if (changed) {
          printFloor(strip, shown);
          r.print(strip);
          drawn = { end: view.end, span: view.span };
        }
        dirty = false;
        still = changed ? 0 : still + 1;
        if (changed || r.samples() < SAMPLES) {
          if (changed && raw > 0 && raw < 200) {
            slow += (raw - slow) * 0.1;
            if (slow > 24 && quality > 0.55) [quality, slow] = [Math.max(0.55, quality - 0.15), 16];
          }
          const full = Math.min(devicePixelRatio || 1, 1.5);
          r.draw({ camera, scene: { ...scene, count: scene.rows.length }, theme, half: HALF, gray, width: size.width, height: size.height }, full * (still > 2 ? 1 : quality), changed);
        }
        const running = data.running[0];
        const color = running && view.follow && !isStale(data.readAt, now) ? (theme.people[slotOf(running.who)] ?? null) : null;
        drawOverlay(g, shown, camera, hot !== null, color);
      } else {
        camera = null;
        drawFlat(g, shown, hot);
        dirty = false;
        drawn = { end: view.end, span: view.span };
      }
      canvas.style.filter = flat && gray ? `saturate(${1 - gray})` : "";
    } catch (error) {
      if (!flat) {
        log.warn("Usage chart 3D draw failed, falling back to 2D", undefined, error);
        renderer?.dispose();
        renderer = null;
        setFlat(true);
      } else {
        drawFailed = true;
        log.error("Usage chart 2D draw failed; stopping animation loop", undefined, error);
        return;
      }
    }
    emit(now);
    placeCard();
    const resting = moving <= 0.004 && arrived(view) && (flat || (!waiting && renderer!.samples() >= SAMPLES));
    if (waiting) sleep = window.setTimeout(() => wake(false), 60);
    else if (!resting) wake(false);
    else {
      last = 0;
      // Following now, the picture slides. Wake once it has moved about half a pixel.
      if (view.follow) sleep = window.setTimeout(() => wake(false), clamp((view.span / size.width) * 0.6, 1000, 60_000));
    }
  }

  function emit(now: number) {
    if (!data || !view) return;
    const level = levelNow();
    const axis = axisFor(level, now);
    const t0 = view.end - view.span;
    const format = view.span > 300 * DAY ? { ...DATE, year: "numeric" as const } : view.span > 2 * DAY ? DATE : view.span > 20 * HOUR ? { weekday: "short" as const, ...CLOCK } : CLOCK;
    const share = shares(data, slots, slotOf, t0, Math.min(view.end, now));
    const off = onlyIndex();
    let shownCard: Card | null = null;
    if (hot !== null) {
      const bar = scene.bars.get(hot) ?? loadBar(data, axis, hot, slots, slotOf, now);
      shownCard = card(data, bar, level, slots, (k) => off !== null && off !== k, part, now);
    }
    const state: ChartState = {
      headline: headline(data, slots, slotOf, axisFor(WEEK_LEVEL, now), level, t0, view.end, now),
      status: status(data, now),
      range: `${say(t0, format)} to ${view.follow ? "now" : say(view.end, format)}`,
      active: RANGES.findIndex(([, span]) => Math.abs(view!.toSpan / span - 1) < 0.02),
      people: slots.map((slot, k) => ({ ...slot, share: Math.round(share[k]), off: off !== null && off !== k })),
      follow: view.follow,
      flat,
      canDraw3d: !!renderer,
      fold,
      card: shownCard,
    };
    const key = JSON.stringify(state);
    if (key !== sent) onState(state);
    sent = key;
  }

  function placeCard() {
    const element = cardElement();
    if (!element || hot === null || !data) return;
    const axis = axisFor(levelNow(), Date.now());
    const x = scene.xOf((axis.start(hot) + axis.start(hot + 1)) / 2);
    const at = flat || !camera ? [flatX(frameBox, x), frameBox.top + 30] : project(camera, [x, HEIGHT, 0], frameBox);
    const width = element.offsetWidth;
    const left = at[0] > size.width / 2 ? at[0] - width - 64 : at[0] + 64;
    const top = clamp(at[1] - 20, 8, Math.max(8, frameBox.bottom - element.offsetHeight + 20));
    element.style.transform = `translate(${clamp(left, 8, size.width - width - 8)}px, ${top}px)`;
  }

  /** Where across the screen (0 to 1) a point is, measured along the front of the row. */
  function across(x: number, y: number): number {
    if (flat || !camera) {
      const spanX = size.width - FLAT_LEFT - FLAT_RIGHT;
      return spanX > 0 ? (x - FLAT_LEFT) / spanX : 0;
    }
    const d = ray(camera, x, y, frameBox);
    const t = (DEPTH - camera.ro[2]) / d[2];
    return (camera.ro[0] + d[0] * t + HALF) / (2 * HALF);
  }

  /** The slot drawn at height `h` of a bar, from 0 to 1, or -1 for its empty part. */
  function slotAt(shownParts: number[], h: number): number {
    let top = 0;
    for (let k = 0; k < slots.length; k++) {
      top += Math.max(0, shownParts[k]);
      if (h >= 0 && h < top) return k;
    }
    return -1;
  }

  function barUnder(x: number, y: number): { i: number; k: number } | null {
    if (flat || !camera) {
      const u = across(x, y);
      if (u < -0.03 || u > 1.04 || y < frameBox.top - 20 || y > frameBox.bottom) return null;
      const at = (u * 2 - 1) * HALF;
      let near = Math.max(scene.pitch * 0.6, 0.12);
      let found: (typeof scene.rows)[number] | null = null;
      for (const row of scene.rows) if (Math.abs(row.x - at) < near) [near, found] = [Math.abs(row.x - at), row];
      const base = frameBox.bottom - 26;
      const plot = base - frameBox.top;
      if (found && plot > 0) return { i: found.i, k: slotAt(found.cell.shown, (base - y) / plot) };
    } else {
      const d: Vec = ray(camera, x, y, frameBox);
      let near = Infinity;
      let found: { i: number; k: number } | null = null;
      let above: { i: number; k: number } | null = null;
      let aboveAt = Infinity;
      for (const row of scene.rows.slice(0, MAX_SHEETS)) {
        const t = (row.x - camera.ro[0]) / d[0];
        const h = camera.ro[1] + d[1] * t;
        if (!Number.isFinite(t) || t < 0 || t > near || row.cell.up < 0.7 || h <= 0 || h >= HEIGHT || Math.abs(camera.ro[2] + d[2] * t) >= DEPTH) continue;
        const k = slotAt(row.cell.shown, h / HEIGHT);
        // Glass that can be seen comes before the empty space over a bar in front of it.
        if (k >= 0) [near, found] = [t, { i: row.i, k }];
        else if (t < aboveAt) [aboveAt, above] = [t, { i: row.i, k }];
      }
      if (found || above) return found ?? above;
    }
    // A stretch with no data has no sheet, but can still be looked at.
    const at = (across(x, y) * 2 - 1) * HALF;
    const hole = scene.holes.find((one) => at >= one.x0 && at < one.x1);
    if (!hole || y > frameBox.bottom || y < frameBox.top) return null;
    const axis = axisFor(levelNow(), Date.now());
    return { i: axis.index(scene.timeAt(across(x, y))), k: -1 };
  }

  function open(i: number, k: number) {
    const axis = axisFor(levelNow(), Date.now());
    const slot = slots[k];
    // Only friends have turns here, and "Others" is more than one person. For the rest, everyone's are shown.
    const who = slot && slot.key !== OTHERS && isFriend(slot.key) ? slot.key : undefined;
    onOpen({ from: axis.start(i), to: axis.start(i + 1), ...(who ? { who } : {}) });
  }

  function pan(by: number) {
    if (!view) return;
    view.toEnd += by;
    settle(view, Date.now());
    wake();
  }

  function zoomBy(factor: number, at?: number) {
    if (!view) return;
    pick(null);
    zoom(view, factor, Date.now(), at);
    wake();
  }

  /** Picks the next bar left or right, stepping over folded stretches and sliding the view along. */
  function step(by: -1 | 1) {
    if (!view || !data) return;
    const now = Date.now();
    const axis = axisFor(levelNow(), now);
    const newest = axis.index(Math.min(view.end, now) - 1);
    let i = hot === null ? newest : hot + by;
    const folded = scene.gaps.find((gap) => !gap.off && i >= gap.a && i < gap.b);
    if (folded) i = by < 0 ? folded.a - 1 : folded.b;
    i = Math.min(i, axis.index(now - 1));
    if (axis.start(i + 1) <= now - YEAR) return;
    const [from, to] = [axis.start(i), Math.min(axis.start(i + 1), now)];
    if (from < view.toEnd - view.toSpan) pan(from - (view.toEnd - view.toSpan));
    else if (to > view.toEnd) pan(to - view.toEnd);
    pinned = true;
    pick(i);
  }

  /** Moves between the people in the picked bar. */
  function stepPerson(by: -1 | 1) {
    if (hot === null) return;
    const bar = scene.bars.get(hot);
    if (!bar) return;
    const present = slots.map((_, k) => k).filter((k) => bar.amounts[k] > 1e-9 && (onlyIndex() === null || onlyIndex() === k));
    const at = present.indexOf(part);
    pick(hot, present[at < 0 ? (by > 0 ? 0 : present.length - 1) : at + by] ?? -1);
  }

  const events = new AbortController();
  const on = <K extends keyof HTMLElementEventMap>(type: K, listener: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions) =>
    canvas.addEventListener(type, listener, { ...options, signal: events.signal });

  const where = (event: MouseEvent): [number, number] => {
    const box = canvas.getBoundingClientRect();
    return [event.clientX - box.left, event.clientY - box.top];
  };

  on(
    "wheel",
    (event) => {
      event.preventDefault();
      if (!view) return;
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        pick(null);
        return pan((event.deltaX / size.width) * view.toSpan);
      }
      const u = clamp(across(...where(event)), 0, 1);
      const time = scene.timeAt(u);
      const at = clamp((time - (view.end - view.span)) / view.span, 0, 1);
      // A pinch on a touchpad arrives as a wheel with Ctrl held, in much smaller steps.
      zoomBy(Math.exp(clamp(event.deltaY, -60, 60) * (event.ctrlKey ? 0.015 : 0.006)), u > 0.94 && view.follow ? 1 : at);
    },
    { passive: false },
  );

  const fingers = new Map<number, number>();
  type Drag = { kind: "slide"; u: number; end: number; rate: number } | { kind: "pinch"; apart: number; span: number; middle: number; time: number; end: number };
  let drag: Drag | null = null;
  let moved = false;
  let downY = 0;

  function grab() {
    const places = [...fingers.values()];
    if (!view) return;
    if (places.length > 1) {
      const middle = (places[0] + places[1]) / 2;
      const time = (scene.timeAt(middle) - (view.end - view.span)) / view.span;
      drag = { kind: "pinch", apart: Math.max(0.03, Math.abs(places[0] - places[1])), span: view.toSpan, middle, time, end: view.toEnd - view.toSpan * (1 - time) };
    } else if (places.length) {
      // Folded stretches take less room than their time, so dragging goes by what is drawn.
      const drawnTime = scene.timeAt(1) - scene.timeAt(0);
      drag = { kind: "slide", u: places[0], end: view.toEnd, rate: drawnTime / view.span };
    } else drag = null;
  }

  on("pointerdown", (event) => {
    if (event.button > 0) return;
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or cancelled pointer events may not be capturable.
    }
    const [x, y] = where(event);
    if (!fingers.size) [downY, moved] = [y, false];
    else moved = true;
    fingers.set(event.pointerId, across(x, downY));
    pointer = [0, 0];
    grab();
  });

  on("pointermove", (event) => {
    const [x, y] = where(event);
    if (!fingers.has(event.pointerId)) {
      if (event.pointerType !== "mouse") return;
      const bar = barUnder(x, y);
      pinned = false;
      pick(bar?.i ?? null, bar?.k ?? -1);
      canvas.style.cursor = bar ? "pointer" : "";
      if (!calm && !flat) {
        pointer = [x / size.width - 0.5, y / size.height - 0.5];
        wake(false);
      }
      return;
    }
    fingers.set(event.pointerId, across(x, downY));
    const places = [...fingers.values()];
    if (!view || !drag) return;
    if (drag.kind === "pinch" && places.length > 1) {
      pick(null);
      const apart = Math.max(0.03, Math.abs(places[0] - places[1]));
      view.toSpan = (drag.span * drag.apart) / apart;
      settle(view, Date.now());
      view.toEnd = drag.end + view.toSpan * (1 - drag.time - ((places[0] + places[1]) / 2 - drag.middle));
      settle(view, Date.now());
      wake();
    } else if (drag.kind === "slide") {
      const by = places[0] - drag.u;
      if (Math.abs(by) * size.width > 5) moved = true;
      if (!moved) return;
      pick(null);
      canvas.style.cursor = "grabbing";
      view.toEnd = drag.end - by * view.toSpan * drag.rate;
      settle(view, Date.now());
      wake();
    }
  });

  const release = (event: PointerEvent) => {
    if (!fingers.delete(event.pointerId)) return;
    canvas.style.cursor = "";
    if (event.type === "pointerup" && !moved && !fingers.size) {
      const bar = barUnder(...where(event));
      if (!bar) pick(null);
      // A finger has no hover, so the first tap shows the card and the second opens it.
      else if (event.pointerType === "touch" && !(pinned && hot !== null && Math.abs(bar.i - hot) <= 1)) {
        pick(bar.i, bar.k);
        pinned = true;
      } else open(event.pointerType === "touch" ? hot! : bar.i, bar.k);
    }
    grab();
  };
  on("pointerup", release);
  on("pointercancel", release);
  on("pointerleave", (event) => {
    if (event.pointerType !== "mouse" || fingers.size) return;
    pointer = [0, 0];
    pick(null);
    wake(false);
  });
  on("blur", () => pick(null));

  on("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const { key } = event;
    if (key === "+" || key === "=") zoomBy(0.6);
    else if (key === "-") zoomBy(1.7);
    else if (key === "ArrowLeft" || key === "ArrowRight") step(key === "ArrowLeft" ? -1 : 1);
    else if (key === "ArrowUp" || key === "ArrowDown") stepPerson(key === "ArrowUp" ? 1 : -1);
    else if (key === "PageUp" || key === "PageDown") {
      pick(null);
      pan((key === "PageUp" ? -0.8 : 0.8) * (view?.toSpan ?? 0));
    } else if (key === "Home") chart.now();
    else if ((key === "Enter" || key === " ") && hot !== null) open(hot, part);
    else return;
    event.preventDefault();
  });

  const resize = new ResizeObserver(measure);
  for (const element of [host, ...watch]) resize.observe(element);
  const stopTheme = onThemeChange(retheme);
  calmQuery.addEventListener("change", () => (calm = calmQuery.matches), { signal: events.signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (!document.hidden) return wake();
      cancelAnimationFrame(raf);
      clearTimeout(sleep);
      raf = last = 0;
    },
    { signal: events.signal },
  );
  // The words age by the second, without anything being redrawn.
  const clock = window.setInterval(() => {
    if (document.hidden || !data) return;
    const now = Date.now();
    emit(now);
    if (isStale(data.readAt, now) !== wasStale) wake();
  }, 1000);
  void document.fonts?.load('600 40px "Geist Variable"').then(
    () => wake(),
    () => {},
  );

  const chart: Chart = {
    setData(next, nextVersion) {
      data = next;
      version = nextVersion;
      const now = Date.now();
      view ??= makeView(firstSpan(next.since, now), now);
      const who = [...next.names.keys()];
      const index = new Map(who.map((name, i) => [name, i]));
      const totals = sums(next.rows, -Infinity, Infinity, (name) => index.get(name) ?? -1, who.length);
      const made = makeSlots(next.names, new Map(who.map((name, i) => [name, totals[i]])));
      // Keeps the order people already have, so nothing swaps places while you look.
      const same =
        made.length === slots.length &&
        made.every((slot) =>
          slots.some(
            (old) =>
              old.key === slot.key &&
              old.name === slot.name &&
              old.members.length === slot.members.length &&
              old.members.every((m) => slot.members.includes(m)),
          ),
        );
      if (!same || !theme) {
        slots = made;
        slotOf = slotLookup(slots);
        theme = readTheme(host, slots.map((slot) => slot.color));
      }
      if (!size.width) measure();
      wake();
    },
    range(span) {
      if (!view) return;
      pick(null);
      const middle = view.toEnd - view.toSpan / 2;
      view.toEnd = view.follow ? Date.now() : span < view.toSpan ? middle + span / 2 : view.toEnd;
      view.toSpan = span;
      settle(view, Date.now());
      wake();
    },
    now() {
      if (!view) return;
      pick(null);
      view.follow = true;
      view.toEnd = Date.now();
      wake();
    },
    zoom: (factor) => zoomBy(factor),
    fold(on) {
      fold = on;
      pick(null);
      wake();
    },
    flat: setFlat,
    only(key) {
      only = only === key ? null : key;
      wake();
    },
    placeCard,
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      clearTimeout(sleep);
      clearInterval(clock);
      events.abort();
      stopTheme();
      resize.disconnect();
      renderer?.dispose();
      renderer = null;
      picture.remove();
      canvas.remove();
    },
  };
  if (flat) picture.style.visibility = "hidden";
  return chart;
}
