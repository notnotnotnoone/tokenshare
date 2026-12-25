import { useEffect, useRef } from "react";
import { setBackdrop } from "../lib/pane";
import { rememberField, resolve } from "../lib/tone";

export interface Band {
  /** A color name from the stylesheet, such as `lilac`. */
  color: string;
  weight: number;
}

/**
 * The color behind the glass. You have one band, and so does each friend, wider the more they have
 * used. The upper edges are crisp so the glass has something to bend.
 */
export function Backdrop({ bands }: { bands: Band[] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const key = JSON.stringify(bands);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const theme = window.matchMedia("(prefers-color-scheme: dark)");
    const draw = () => paint(canvas, JSON.parse(key) as Band[], theme.matches);
    let timer = 0;
    const later = () => {
      clearTimeout(timer);
      timer = window.setTimeout(draw, 60);
    };
    draw();
    window.addEventListener("resize", later);
    theme.addEventListener("change", draw);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("resize", later);
      theme.removeEventListener("change", draw);
    };
  }, [key]);

  return <canvas ref={ref} className="backdrop" aria-hidden="true" />;
}

function paint(canvas: HTMLCanvasElement, bands: Band[], dark: boolean) {
  const [w, h] = [innerWidth, innerHeight];
  const density = Math.min(devicePixelRatio, 2);
  canvas.width = w * density;
  canvas.height = h * density;
  const pen = canvas.getContext("2d")!;
  pen.scale(density, density);
  const css = (color: string, alpha = 1) => `rgb(${resolve(color).join(" ")} / ${alpha})`;

  pen.fillStyle = css("var(--bg)");
  pen.fillRect(0, 0, w, h);

  const total = bands.reduce((sum, b) => sum + b.weight, 0) || 1;
  const reach = h * 1.5;
  let top = -h * 0.12;
  bands.forEach((band, i) => {
    // Every band runs from the lower left to the upper right, with its own slow wave.
    const edge = (x: number) => top + (1 - x / w) * h * 0.52 + Math.sin((x / w) * Math.PI * 1.7 + i * 2.1) * h * 0.075;
    pen.beginPath();
    pen.moveTo(0, edge(0));
    for (let x = 0; x <= w + 16; x += 16) pen.lineTo(x, edge(x));
    pen.lineTo(w + 16, h * 2.5);
    pen.lineTo(0, h * 2.5);
    pen.closePath();

    const middle = edge(w / 2);
    const fill = pen.createLinearGradient(w * 0.42, middle, w * 0.62, middle + Math.max(h * 0.5, (reach * band.weight) / total));
    fill.addColorStop(0, css(`var(--${band.color})`));
    fill.addColorStop(0.45, css(`var(--${band.color}-2)`));
    fill.addColorStop(1, css("var(--bg)"));
    pen.save();
    pen.shadowColor = dark ? "#000c" : "#0004";
    pen.shadowBlur = 46 * density;
    pen.shadowOffsetY = -10 * density;
    pen.fillStyle = fill;
    pen.fill();
    pen.restore();
    top += (reach * band.weight) / total;
  });

  pen.fillStyle = css("var(--bg)", dark ? 0.3 : 0.12);
  pen.fillRect(0, 0, w, h);
  setBackdrop(canvas);
  rememberField(canvas);
}
