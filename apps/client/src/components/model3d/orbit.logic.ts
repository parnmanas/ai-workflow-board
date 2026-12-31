/**
 * Where somebody looks at a model from: around it (`yaw`, `pitch`), how large it is shown (`zoom`, 1 shows all of it) and at which
 * point (`target`, measured from its middle), which is in the middle of the view and stays there while the model turns. The model
 * stands upright: x to the right, y up, z towards whoever looks from the front.
 */
export type Vec3 = [number, number, number];
export interface Orbit { yaw: number; pitch: number; zoom: number; target: Vec3 }
/** What it is seen in: the height in pixels, and how far in front of the model's middle the camera stands. It never goes nearer, or it would stand inside the model: zooming enlarges, as a telephoto lens does. */
export interface Frame { height: number; distance: number }

const RAD = Math.PI / 180;
/** From the front, a little to the right and from above: three sides show. */
export const START: Orbit = { yaw: 35 * RAD, pitch: 28 * RAD, zoom: 1, target: [0, 0, 0] };
/** Up and down of the picture, in radians. Narrow, as from some distance: parallel edges stay nearly parallel. */
export const FIELD_OF_VIEW = 28 * RAD;
const STEEPEST = 89 * RAD;
const ZOOM_MIN = 0.4;
const ZOOM_MAX = 30;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Right and up on the screen, and from the model to whoever looks. */
export function axes({ yaw, pitch }: Pick<Orbit, 'yaw' | 'pitch'>): { right: Vec3; up: Vec3; back: Vec3 } {
  const [sy, cy, sp, cp] = [Math.sin(yaw), Math.cos(yaw), Math.sin(pitch), Math.cos(pitch)];
  return { right: [cy, 0, -sy], up: [-sy * sp, cp, -cy * sp], back: [sy * cp, sp, cy * cp] };
}

/** How much nearer than the model's middle the target is. */
export function nearness(orbit: Orbit): number {
  const { back } = axes(orbit);
  return orbit.target.reduce((sum, value, i) => sum + value * back[i], 0);
}

/** How much of the model one pixel covers where the target is. */
export function perPixel(orbit: Orbit, { height, distance }: Frame): number {
  return (2 * Math.tan(FIELD_OF_VIEW / 2) * (distance - nearness(orbit))) / (orbit.zoom * height);
}

/** Takes the target nearer or farther, straight along the view: nothing changes on the screen, but what turns, moves and grows from then on does so around it. */
export function focus(orbit: Orbit, nearer: number): Orbit {
  const { back } = axes(orbit);
  return { ...orbit, target: orbit.target.map((value, i) => value + back[i] * nearer) as Vec3 };
}

/** The model follows the finger: `dx`, `dy` in pixels. A swipe as long as the view is high turns it around once. */
export function turn(orbit: Orbit, dx: number, dy: number, { height }: Pick<Frame, 'height'>): Orbit {
  const speed = (2 * Math.PI) / Math.max(height, 360);
  return { ...orbit, yaw: orbit.yaw - dx * speed, pitch: clamp(orbit.pitch + dy * speed, -STEEPEST, STEEPEST) };
}

function moved(orbit: Orbit, x: number, y: number, { distance }: Frame): Orbit {
  const { right, up } = axes(orbit);
  const target = orbit.target.map((value, i) => value + right[i] * x + up[i] * y) as Vec3;
  // Not farther than this from the model, or it would be lost, and the camera would come too near when it turns.
  const back = Math.min(1, distance / 2 / (Math.hypot(...target) || 1));
  return { ...orbit, target: target.map((value) => value * back) as Vec3 };
}

/** What has been taken hold of (the target's distance, see `focus`) follows the finger. */
export function pan(orbit: Orbit, dx: number, dy: number, frame: Frame): Orbit {
  const covers = perPixel(orbit, frame);
  return moved(orbit, -dx * covers, dy * covers, frame);
}

/** What is under the pointer stays there; `x`, `y` are pixels from the middle of the view, down is positive. */
export function zoomAt(orbit: Orbit, factor: number, x: number, y: number, frame: Frame): Orbit {
  const zoom = clamp(orbit.zoom * factor, ZOOM_MIN, ZOOM_MAX);
  const less = perPixel(orbit, frame) * (1 - orbit.zoom / zoom);
  return { ...moved(orbit, x * less, -y * less, frame), zoom };
}

/**
 * How far away the whole model fits, also while it is turned around: a cylinder around it has to, not the ball around it, which
 * would leave flat things small. `size` is width, height, depth of the upright model; `aspect` is width by height of the view.
 */
export function fitDistance(size: Vec3, aspect: number, pitch = START.pitch): number {
  const radius = Math.hypot(size[0], size[2]) / 2;
  const tall = Math.tan(FIELD_OF_VIEW / 2);
  const margin = 1.08;
  let distance = 0;
  for (let i = 0; i < 48; i++) {
    const angle = (i / 48) * 2 * Math.PI;
    for (const y of [-size[1] / 2, size[1] / 2]) {
      const z = Math.sin(angle) * radius;
      const nearer = y * Math.sin(pitch) + z * Math.cos(pitch);
      const across = Math.abs(Math.cos(angle) * radius) / aspect;
      const above = Math.abs(y * Math.cos(pitch) - z * Math.sin(pitch));
      distance = Math.max(distance, (Math.max(across, above) * margin) / tall + nearer);
    }
  }
  return distance || 1;
}

export function sameView(a: Orbit, b: Orbit): boolean {
  return a.yaw === b.yaw && a.pitch === b.pitch && a.zoom === b.zoom && a.target.every((value, i) => value === b.target[i]);
}
