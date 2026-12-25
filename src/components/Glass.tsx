import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { animate, Fitted, outline, Spring, type Optics, type Shape } from "../lib/glass";
import { drawPane } from "../lib/pane";
import { behind, onFieldChange, resolve, tintFor } from "../lib/tone";

const OPTICS = {
  tile: { bezel: 15, depth: 24, still: true },
  panel: { bezel: 12, depth: 20 },
  card: { bezel: 12, depth: 20, still: true },
  sheet: { bezel: 20, depth: 26, plain: true },
  handle: { bezel: 13, depth: 17, magnify: 1.18 },
  bar: { bezel: 12, depth: 20 },
} satisfies Record<string, Optics>;

/** The least tint each kind may have. Contrast can only push it up. */
const CLEAREST = { tile: 0.5, sheet: 0.56, bar: 0.34 };

/** Fills its parent with glass. The parent needs `isolation: isolate` and its own corner radius. */
export function Glass({ kind }: { kind: "tile" | "panel" | "card" | "sheet" | "handle" }) {
  const ref = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const el = ref.current!;
    const fitted = new Fitted(el, OPTICS[kind]);
    const view = el.querySelector("canvas");
    let r = 0;
    const draw = () => {
      if (view) el.toggleAttribute("data-drawn", drawPane(view, r, OPTICS[kind]));
    };
    const fit = () => {
      const { offsetWidth: w, offsetHeight: h } = el;
      r = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
      draw();
      fitted.fit([{ x: 0, y: 0, w, h, r }], 1, w, h, kind === "handle" ? 0.5 : 1);
      tone();
    };
    const tone = () => {
      if (kind !== "tile" && kind !== "sheet") return;
      const colors = behind(el.getBoundingClientRect(), kind === "sheet");
      el.style.setProperty("--clear", tintFor(resolve("var(--mu)", el), resolve("var(--tint)", el), colors, CLEAREST[kind]).toFixed(2));
    };
    fit();

    // While the window is being dragged larger, the frost carries on alone.
    let timer = 0;
    const resized = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(fit, 80);
    });
    resized.observe(el);
    const forget = onFieldChange(() => (draw(), tone()));

    // A tile moves over a backdrop that stays put, so what it shows changes as the board scrolls.
    let queued = false;
    const scrolled = (event: Event) => {
      if (queued || !(event.target instanceof Element) || !event.target.contains(el)) return;
      queued = true;
      requestAnimationFrame(() => ((queued = false), draw()));
    };
    if (view) document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    return () => {
      clearTimeout(timer);
      resized.disconnect();
      document.removeEventListener("scroll", scrolled, { capture: true });
      forget();
      fitted.remove();
    };
  }, [kind]);

  return (
    <span ref={ref} className={`glass g-${kind}`} aria-hidden="true">
      {kind === "tile" && <canvas />}
      <i className="lens" />
      <i className="frost" />
      <i className="light" />
    </span>
  );
}

const PAD = 12;
/** Drops this close, in pixels, start to run together. At rest the bar keeps them just apart. */
const BLEND = 11;
const SWELL = 2.5;

/**
 * Controls that share one body of glass. Each child is a drop. Pointing at one makes it swell until it
 * touches its neighbours, and the outline between them is a smooth union rather than two edges.
 */
export function Drops({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();

  useLayoutEffect(() => {
    const el = ref.current!;
    const body = el.querySelector<HTMLElement>(":scope > .glass")!;
    const rims = [...body.querySelectorAll("path")];
    const fitted = new Fitted(body, OPTICS.bar);
    const swell = new Map<HTMLElement, Spring>();
    const drops = () => [...el.children].filter((c): c is HTMLElement => c instanceof HTMLElement && c !== body);

    const draw = (settled: boolean) => {
      const origin = el.getBoundingClientRect();
      const [w, h] = [Math.round(origin.width) + PAD * 2, Math.round(origin.height) + PAD * 2];
      const shapes: Shape[] = drops().map((drop) => {
        // The live box, so a pressed drop carries its glass with it.
        const b = drop.getBoundingClientRect();
        const out = swell.get(drop)?.value ?? 0;
        return { x: b.left - origin.left + PAD - out, y: b.top - origin.top + PAD - out / 3, w: b.width + out * 2, h: b.height + (out * 2) / 3, r: 12 };
      });
      if (!shapes.length) return;
      const path = outline(shapes, BLEND, w, h);
      body.style.clipPath = `path("${path}")`;
      for (const rim of rims) rim.setAttribute("d", path);
      fitted.fit(shapes, BLEND, w, h, settled ? 1 : 2);
    };

    const step = (seconds: number) => {
      let moving = false;
      for (const spring of swell.values()) moving = spring.step(seconds) || moving;
      moving = moving || drops().some((d) => d.style.scale || d.style.translate);
      draw(!moving);
      return moving;
    };

    const point = (event: PointerEvent) => {
      const over = event.type === "pointerleave" ? undefined : drops().find((d) => d.contains(event.target as Node));
      for (const drop of drops()) {
        const spring = swell.get(drop) ?? new Spring(0, 0.3, 0.72);
        swell.set(drop, spring);
        spring.target = drop === over && drop.matches("button:not(:disabled)") ? SWELL : 0;
      }
      animate(step);
    };

    const tone = () => {
      const colors = behind(el.getBoundingClientRect(), true);
      const pick = (ink: string, tint: string) => tintFor(resolve(`var(--${ink})`), resolve(`var(--${tint})`), colors, CLEAREST.bar);
      const dark = pick("ink", "bar-light");
      const light = pick("paper", "bar-dark");
      // Changing sides has to be clearly better, or text would flicker while the board scrolls under it.
      const now = el.dataset.text ?? (light < dark ? "light" : "dark");
      const next = now === "dark" ? (light < dark - 0.12 ? "light" : "dark") : dark < light - 0.12 ? "dark" : "light";
      el.dataset.text = next;
      body.style.setProperty("--clear", (next === "dark" ? dark : light).toFixed(2));
    };

    let queued = false;
    const scrolled = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        tone();
      });
    };

    draw(true);
    tone();
    const resized = new ResizeObserver(() => draw(true));
    resized.observe(el);
    for (const drop of drops()) resized.observe(drop);
    const events = ["pointerover", "pointerleave", "pointerdown", "pointermove", "pointerup"] as const;
    for (const name of events) el.addEventListener(name, point);
    window.addEventListener("pointerup", point);
    document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    const forget = onFieldChange(tone);
    return () => {
      resized.disconnect();
      for (const name of events) el.removeEventListener(name, point);
      window.removeEventListener("pointerup", point);
      document.removeEventListener("scroll", scrolled, { capture: true });
      forget();
      fitted.remove();
    };
  }, []);

  return (
    <div ref={ref} className="drops">
      <span className="glass bar-glass" aria-hidden="true" style={{ inset: -PAD }}>
        <i className="lens" />
        <i className="frost" />
        <svg className="rim">
          <defs>
            <linearGradient id={`${id}rim`} x2="1" y2="1">
              <stop stopColor="var(--rim)" />
              <stop offset="0.35" stopColor="var(--rim-low)" />
              <stop offset="0.65" stopColor="var(--rim-low)" />
              <stop offset="1" stopColor="var(--rim)" />
            </linearGradient>
            <radialGradient id={`${id}lamp`} gradientUnits="userSpaceOnUse" cx="-300" cy="-300" r="130">
              <stop stopColor="var(--shine)" />
              <stop offset="1" stopColor="var(--shine)" stopOpacity="0" />
            </radialGradient>
          </defs>
          <path />
          <path stroke={`url(#${id}rim)`} />
          <path stroke={`url(#${id}lamp)`} />
        </svg>
      </span>
      {children}
    </div>
  );
}

/**
 * The marker behind the picked choice. It leaves as one drop and arrives as one, and in between its
 * front and back edges move at different speeds, so it stretches, thins and pulls itself together.
 */
export function Pick({ picked }: { picked: string }) {
  const ref = useRef<SVGSVGElement>(null);
  const id = useId();
  const state = useRef<{ lead: Spring[]; trail: Spring[] } | null>(null);

  useEffect(() => {
    const svg = ref.current!;
    const group = svg.parentElement!;
    const place = () => {
      const button = group.querySelector<HTMLElement>('[aria-pressed="true"]');
      svg.style.display = button ? "" : "none";
      return button && [button.offsetLeft, button.offsetTop, button.offsetWidth, button.offsetHeight];
    };
    const draw = () => {
      const { lead, trail } = state.current!;
      const shape = (s: Spring[], thin: number): Shape => ({
        x: s[0].value + PAD,
        y: s[1].value + PAD + thin,
        w: Math.max(4, s[2].value),
        h: Math.max(4, s[3].value - thin * 2),
        r: parseFloat(getComputedStyle(svg).borderTopLeftRadius) || 8,
      });
      const apart = Math.hypot(lead[0].value - trail[0].value, lead[1].value - trail[1].value);
      const thin = Math.min(5, apart / 9);
      const shapes = apart < 0.5 ? [shape(lead, 0)] : [shape(lead, thin / 3), shape(trail, thin)];
      const path = outline(shapes, 22, group.offsetWidth + PAD * 2, group.offsetHeight + PAD * 2);
      for (const p of svg.querySelectorAll("path")) p.setAttribute("d", path);
    };
    const step = (seconds: number) => {
      const moving = [...state.current!.lead, ...state.current!.trail].map((s) => s.step(seconds, 0.05)).some(Boolean);
      draw();
      return moving;
    };

    const to = place();
    if (to && !state.current) {
      state.current = { lead: to.map((v) => new Spring(v, 0.26, 0.82)), trail: to.map((v) => new Spring(v, 0.42, 1)) };
      draw();
    } else if (to) {
      const { lead, trail } = state.current!;
      to.forEach((v, i) => (lead[i].target = trail[i].target = v));
      animate(step);
    }

    const resized = new ResizeObserver(() => {
      const now = place();
      if (!now || !state.current) return;
      const { lead, trail } = state.current;
      if (now.every((v, i) => v === lead[i].target)) return;
      now.forEach((v, i) => (lead[i].jump(v), trail[i].jump(v)));
      draw();
    });
    resized.observe(group);
    return () => resized.disconnect();
  }, [picked]);

  return (
    <svg ref={ref} className="pick" style={{ inset: -PAD }} aria-hidden="true">
      <defs>
        <linearGradient id={id} x2="0" y2="1">
          <stop stopColor="#fff" stopOpacity="0.55" />
          <stop offset="0.6" stopColor="#fff" stopOpacity="0" />
          <stop offset="1" stopColor="#fff" stopOpacity="0.25" />
        </linearGradient>
      </defs>
      <path />
      <path stroke={`url(#${id})`} />
    </svg>
  );
}
