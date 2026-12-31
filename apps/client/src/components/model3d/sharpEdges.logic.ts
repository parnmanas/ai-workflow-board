export interface SharpEdges {
  /** Lines, two points each. `one` and `other` say for each point where the two triangles that meet there look to. */
  points: Float32Array;
  one: Float32Array;
  other: Float32Array;
  /** A body without holes, whose triangles look outwards: nobody ever sees one of them from behind. */
  solid: boolean;
}

/**
 * The edges of a mesh that are sharper than `degrees`, and the rims of its holes. With the directions of its triangles a line can
 * tell that it is on the far side: left to the depth buffer alone, it would shine through in dots where the model is thin.
 * `faceOf` says which face each triangle belongs to, where a file knows its faces: within one there are no edges, however roughly
 * it has been cut into triangles.
 */
export function sharpEdges(position: ArrayLike<number>, index: ArrayLike<number> | null, degrees: number, faceOf?: ArrayLike<number>): SharpEdges {
  const count = index?.length ?? position.length / 3;
  const corner = (i: number) => (index ? index[i] : i);

  let reach = 0;
  for (let i = 0; i < position.length; i++) reach = Math.max(reach, Math.abs(position[i]));
  // Each face brings its own points: the same place is the same point.
  const step = reach * 1e-6 || 1;
  const places = new Map<string, number>();
  const placeOf = new Uint32Array(position.length / 3);
  for (let i = 0; i < placeOf.length; i++) {
    const key = `${Math.round(position[3 * i] / step)} ${Math.round(position[3 * i + 1] / step)} ${Math.round(position[3 * i + 2] / step)}`;
    let place = places.get(key);
    if (place === undefined) { place = places.size; places.set(key, place); }
    placeOf[i] = place;
  }

  /** Where each triangle looks to; 0, 0, 0 while that is not known. */
  const normals = new Float32Array(count);
  const known = (t: number) => normals[t] !== 0 || normals[t + 1] !== 0 || normals[t + 2] !== 0;
  const flat = Math.cos((degrees * Math.PI) / 180);
  /** Edges that have been seen once: their corner in the list of corners. */
  const single = new Map<number, number>();
  const points: number[] = [];
  const one: number[] = [];
  const other: number[] = [];
  const add = (from: number, to: number, a: number, b: number, sign = 1) => {
    for (const i of [corner(from), corner(to)]) {
      points.push(position[3 * i], position[3 * i + 1], position[3 * i + 2]);
      one.push(normals[a], normals[a + 1], normals[a + 2]);
      other.push(sign * normals[b], sign * normals[b + 1], sign * normals[b + 2]);
    }
  };
  const next = (i: number) => (i % 3 === 2 ? i - 2 : i + 1);
  let volume = 0;
  let against = 0;
  for (let t = 0; t < count; t += 3) {
    const [p, q, r] = [placeOf[corner(t)], placeOf[corner(t + 1)], placeOf[corner(t + 2)]];
    if (p === q || q === r || r === p) continue; // Nothing but a line: its neighbours meet there.
    const [a, b, c] = [3 * corner(t), 3 * corner(t + 1), 3 * corner(t + 2)];
    const [ux, uy, uz] = [position[b] - position[a], position[b + 1] - position[a + 1], position[b + 2] - position[a + 2]];
    const [vx, vy, vz] = [position[c] - position[a], position[c + 1] - position[a + 1], position[c + 2] - position[a + 2]];
    const [x, y, z] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const length = Math.hypot(x, y, z);
    volume += x * position[a] + y * position[a + 1] + z * position[a + 2];
    // Thinner than the numbers of a file are exact, it says nothing about a direction, and goes by the first neighbour that does.
    if (length > 10 * step * Math.max(Math.hypot(ux, uy, uz), Math.hypot(vx, vy, vz), Math.hypot(vx - ux, vy - uy, vz - uz))) {
      normals[t] = x / length; normals[t + 1] = y / length; normals[t + 2] = z / length;
    }
    for (let i = t; i < t + 3; i++) {
      const [from, to] = [placeOf[corner(i)], placeOf[corner(next(i))]];
      const key = Math.min(from, to) * places.size + Math.max(from, to);
      const seen = single.get(key);
      if (seen === undefined) { single.set(key, i); continue; }
      single.delete(key);
      if (placeOf[corner(seen)] === from) against++; // Neighbours that look the same way go along their edge in opposite directions.
      const before = seen - (seen % 3);
      if (!known(before)) normals.copyWithin(before, t, t + 3);
      else if (!known(t)) normals.copyWithin(t, before, before + 3);
      if (!known(t) || (faceOf && faceOf[before / 3] === faceOf[t / 3])) continue;
      if (normals[before] * normals[t] + normals[before + 1] * normals[t + 1] + normals[before + 2] * normals[t + 2] < flat) add(i, next(i), before, t);
    }
  }
  const solid = !single.size && !against && volume > 0;
  // A rim shows from both sides.
  for (const i of single.values()) { const t = i - (i % 3); add(i, next(i), t, t, -1); }
  return { points: new Float32Array(points), one: new Float32Array(one), other: new Float32Array(other), solid };
}
