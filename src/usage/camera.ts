// The camera looking at the row of sheets, with the newest end nearest. World y is up, time runs along x.
export type Vec = [number, number, number];

export const HEIGHT = 2.1;
export const DEPTH = 0.95;
export interface Pose {
  azimuth: number;
  elevation: number;
  distance: number;
}
const POSE: Pose = { azimuth: Math.PI - 0.8, elevation: 0.36, distance: 15.4 };
const LENS = 3.6;

export interface Camera {
  ro: Vec;
  U: Vec;
  V: Vec;
  W: Vec;
  zoom: number;
  /** Picture shift in CSS pixels. */
  sx: number;
  sy: number;
}

export interface Frame {
  width: number;
  height: number;
  /** The picture is fitted between these two heights. */
  top: number;
  bottom: number;
  /** Half the length of the row. */
  half: number;
}

const norm = (v: Vec): Vec => {
  const l = Math.hypot(...v);
  return [v[0] / l, v[1] / l, v[2] / l];
};
const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function view(tx: number, ty: number, { azimuth, elevation, distance }: Pose): Camera {
  const target: Vec = [0, 1, 0.1];
  const az = azimuth - tx * 0.22;
  const el = elevation + ty * 0.1;
  const ro: Vec = [target[0] - Math.cos(az) * Math.cos(el) * distance, target[1] + Math.sin(el) * distance, target[2] + Math.sin(az) * Math.cos(el) * distance];
  const W = norm([target[0] - ro[0], target[1] - ro[1], target[2] - ro[2]]);
  const U = norm(cross(W, [0, 1, 0]));
  return { ro, W, U, V: cross(U, W), zoom: 1, sx: 0, sy: 0 };
}

/** Where a point lands on screen, in CSS pixels. */
export function project(camera: Camera, p: Vec, { width, height }: Frame): [number, number] {
  const d: Vec = [p[0] - camera.ro[0], p[1] - camera.ro[1], p[2] - camera.ro[2]];
  const k = (LENS / camera.zoom / dot(camera.W, d)) * height;
  return [(dot(camera.U, d) * k + width) / 2 - camera.sx, height - (dot(camera.V, d) * k + height) / 2 + camera.sy];
}

/** Sizes the picture to the space between the headline and the buttons. */
export function fitCamera(frame: Frame, tilt: [number, number], pose = POSE): Camera {
  const level = view(0, 0, pose);
  const lo = [Infinity, Infinity];
  const hi = [-Infinity, -Infinity];
  for (const x of [-frame.half - 0.25, frame.half + 0.15]) {
    for (const y of [0, HEIGHT]) {
      for (const z of [-DEPTH, DEPTH + (y ? 0 : 0.5)]) {
        const q = project(level, [x, y, z], frame);
        for (const i of [0, 1]) [lo[i], hi[i]] = [Math.min(lo[i], q[i]), Math.max(hi[i], q[i])];
      }
    }
  }
  const zoom = Math.max((hi[0] - lo[0]) / Math.max(40, frame.width - 34), (hi[1] - lo[1]) / Math.max(40, frame.bottom - frame.top));
  const camera = view(tilt[0], tilt[1], pose);
  camera.zoom = zoom;
  camera.sx = ((lo[0] + hi[0]) / 2 - frame.width / 2) / zoom;
  camera.sy = (frame.top + frame.bottom) / 2 - frame.height / 2 - ((lo[1] + hi[1]) / 2 - frame.height / 2) / zoom;
  return camera;
}

/** The direction from the camera through a screen point. */
export function ray(camera: Camera, x: number, y: number, { width, height }: Frame): Vec {
  const ux = ((2 * (x + camera.sx) - width) * camera.zoom) / height;
  const uy = ((2 * (height - y) - height + 2 * camera.sy) * camera.zoom) / height;
  return norm([0, 1, 2].map((i) => ux * camera.U[i] + uy * camera.V[i] + LENS * camera.W[i]) as Vec);
}
