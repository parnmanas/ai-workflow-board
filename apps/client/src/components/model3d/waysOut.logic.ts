import type { Vec3 } from './orbit.logic';

export interface Bounds { min: Vec3; max: Vec3 }
type Side = readonly [axis: number, sign: 1 | -1];

/** The axis of a bolt, a pin or a rod: much longer than wide, and about as deep as wide. */
function longAxis({ min, max }: Bounds): number {
  const sizes = max.map((value, axis) => value - min[axis]);
  const axis = sizes.indexOf(Math.max(...sizes));
  const [a, b] = sizes.filter((_, k) => k !== axis).sort((x, y) => x - y);
  return sizes[axis] > 1.6 * b && b < 1.4 * a ? axis : -1;
}

/**
 * Where the parts go when a model is taken apart. The largest stays; each other one leaves straight along an axis, by the shortest
 * way that frees it from all larger ones (where those have gone): a lid goes up, a wheel to its side. A bolt leaves lengthwise,
 * upwards if that is not much farther. `up` is the axis that points up. Of equal ways the one that shows best at first wins.
 */
export function waysOut(parts: readonly Bounds[], up: 1 | 2): Vec3[] {
  const sides: Side[] = up === 2 ? [[2, 1], [0, 1], [1, -1], [0, -1], [1, 1], [2, -1]] : [[1, 1], [0, 1], [2, 1], [0, -1], [2, -1], [1, -1]];
  const extent = [0, 1, 2].map((axis) => Math.max(...parts.map(({ max }) => max[axis])) - Math.min(...parts.map(({ min }) => min[axis])));
  const across = Math.hypot(...extent);
  const [gap, touching] = [across * 0.06, across * 1e-4];
  const volume = ({ min, max }: Bounds) => (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2]);
  const ways = parts.map((): Vec3 => [0, 0, 0]);
  const placed: Bounds[] = [];
  for (const i of parts.map((_, index) => index).sort((a, b) => volume(parts[b]) - volume(parts[a]))) {
    const { min, max } = parts[i];
    const way = ways[i];
    if (placed.length) {
      const exits = sides.map(([axis, sign]) => {
        let far = 0;
        for (const other of placed) {
          const passes = [0, 1, 2].some((k) => k !== axis && (max[k] <= other.min[k] + touching || min[k] >= other.max[k] - touching));
          if (!passes) far = Math.max(far, sign > 0 ? other.max[axis] - min[axis] : max[axis] - other.min[axis]);
        }
        return { axis, sign, far };
      });
      let exit = exits.reduce((best, one) => (one.far < best.far - touching ? one : best));
      const [first, second] = exits.filter(({ axis }) => axis === longAxis(parts[i]));
      if (first) {
        const end = first.far <= 3 * second.far + gap ? first : second;
        if (end.far <= across / 2) exit = end;
      }
      way[exit.axis] = exit.sign * (exit.far + gap);
    }
    placed.push({ min: min.map((value, k) => value + way[k]) as Vec3, max: max.map((value, k) => value + way[k]) as Vec3 });
  }
  return ways;
}
