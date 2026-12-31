import {
  BackSide, Box3, BufferAttribute, BufferGeometry, Color, DoubleSide, FrontSide, Group, LinearSRGBColorSpace, LineBasicMaterial,
  LineSegments, Loader, LoadingManager, Mesh, MeshBasicMaterial, MeshStandardMaterial, NotEqualStencilFunc, ReplaceStencilOp, Vector3,
  type InstancedMesh, type Material, type Object3D, type SkinnedMesh, type Texture,
} from 'three';
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { ModelFormat } from './modelFormat';
import type { Vec3 } from './orbit.logic';
import { sharpEdges, type SharpEdges } from './sharpEdges.logic';
import { readStep, type StepMesh } from './stepReader';
import { waysOut } from './waysOut.logic';

export interface ModelPart {
  name: string;
  /** For the list of parts, as CSS. */
  color: string;
  node: Group;
  meshes: Mesh[];
  /** Where it stands in the upright model, measured from the model's middle. */
  box: Box3;
  /** The way it goes when the model is taken apart, in the coordinates of the file. */
  away: Vector3;
}

export interface Model {
  /** Upright (y is up) and with its middle at the origin. */
  root: Group;
  parts: ModelPart[];
  /** Width, depth and height in `unit`. */
  size: Vec3;
  /** Empty where the file does not say. */
  unit: string;
  triangles: number;
  surfaces: Material[];
  /** What shows where the model is cut open. */
  insides: Mesh[];
  /** `userData.pull`: see `edgeMaterial`. */
  lines: LineBasicMaterial;
  dispose(): void;
}

interface RawPart { name: string; object: Object3D }
interface Raw { parts: RawPart[]; unit: string; zUp: boolean; /** Not a drawing of shapes: it comes with its own surfaces. */ painted?: boolean }

/** Steel, for what has no colour of its own. */
const PLAIN = 0x93a0b0;
/** Sharper edges than this are drawn as lines, and stay edges when a file has no normals of its own. */
const EDGE_ANGLE = 32;
/** With more triangles the lines take long and say little. */
const LINES_UP_TO = 200_000;

function surface(color?: Color, vertexColors = false): MeshStandardMaterial {
  return new MeshStandardMaterial({ color: vertexColors ? 0xffffff : color ?? PLAIN, vertexColors, roughness: 0.55, metalness: 0, side: DoubleSide });
}

/** A file that points at others on the net gets nothing: only what it brings along is read. */
function onlyItself(): LoadingManager {
  const manager = new LoadingManager();
  manager.setURLModifier((url) => (/^(blob|data):/.test(url) ? url : 'data:,'));
  return manager;
}

function stepPart(mesh: StepMesh): RawPart {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(mesh.position, 3));
  geometry.setIndex(new BufferAttribute(mesh.index, 1));
  if (mesh.normal) geometry.setAttribute('normal', new BufferAttribute(mesh.normal, 3)); else geometry.computeVertexNormals();
  const faceOf = new Uint32Array(mesh.index.length / 3);
  mesh.faces.forEach(({ first, last }, i) => faceOf.fill(i, first, last + 1));
  geometry.userData.faceOf = faceOf;
  const colored = (rgb?: readonly number[] | null) => surface(rgb ? new Color().setRGB(rgb[0], rgb[1], rgb[2], LinearSRGBColorSpace) : undefined);
  if (!mesh.faces.some(({ color }) => color)) return { name: mesh.name, object: new Mesh(geometry, colored(mesh.color)) };
  const materials: Material[] = [];
  const known = new Map<string, number>();
  for (const { first, last, color } of mesh.faces) {
    const rgb = color ?? mesh.color;
    const key = String(rgb);
    let index = known.get(key);
    if (index === undefined) { index = materials.push(colored(rgb)) - 1; known.set(key, index); }
    const before = geometry.groups[geometry.groups.length - 1];
    if (before?.materialIndex === index && before.start + before.count === first * 3) before.count += (last - first + 1) * 3;
    else geometry.addGroup(first * 3, (last - first + 1) * 3, index);
  }
  return { name: mesh.name, object: new Mesh(geometry, materials) };
}

function meshesOf(object: Object3D): Mesh[] {
  const meshes: Mesh[] = [];
  object.traverse((node) => { if ((node as Mesh).isMesh) meshes.push(node as Mesh); });
  return meshes;
}

/** Each mesh of a scene as a part of its own, where it stands. */
function apart(scene: Object3D): RawPart[] {
  scene.updateMatrixWorld(true);
  const meshes = meshesOf(scene);
  // A body with bones moves with the scene around it.
  if (meshes.some((mesh) => (mesh as SkinnedMesh).isSkinnedMesh)) return [{ name: scene.name, object: scene }];
  const names = meshes.map((mesh) => mesh.name || mesh.parent?.name || '');
  return meshes.map((mesh, i) => {
    mesh.removeFromParent();
    mesh.matrix.copy(mesh.matrixWorld);
    mesh.matrixAutoUpdate = false;
    mesh.matrixWorldNeedsUpdate = true;
    return { name: names[i], object: mesh };
  });
}

/** Files of bare triangles: round where the shape is round, and of the same stuff as everything else. */
function smooth(geometry: BufferGeometry): BufferGeometry {
  geometry.computeBoundingBox();
  const across = geometry.boundingBox!.getSize(new Vector3()).length();
  return toCreasedNormals(geometry, (EDGE_ANGLE * Math.PI) / 180, across * 1e-6);
}

function restyle(parts: RawPart[], colorOf: (material: Material & { color?: Color }) => Color | undefined): RawPart[] {
  for (const mesh of parts.flatMap(({ object }) => meshesOf(object))) {
    const old = [mesh.material].flat() as Array<Material & { color?: Color }>;
    const vertexColors = mesh.geometry.hasAttribute('color');
    mesh.geometry = smooth(mesh.geometry);
    const next = old.map((material) => surface(colorOf(material), vertexColors));
    mesh.material = Array.isArray(mesh.material) ? next : next[0];
    for (const material of old) material.dispose();
  }
  return parts;
}

const UNITS_3MF: Record<string, string> = { micron: 'µm', millimeter: 'mm', centimeter: 'cm', inch: 'in', foot: 'ft', meter: 'm' };

const READERS: Record<ModelFormat, (file: ArrayBuffer, signal: AbortSignal) => Promise<Raw>> = {
  async step(file, signal) {
    return { zUp: true, unit: 'mm', parts: (await readStep(file, signal)).map(stepPart) };
  },
  async stl(file) {
    const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js');
    const mesh = new Mesh(new STLLoader().parse(file), surface());
    const head = new TextDecoder('latin1').decode(file.slice(0, 80));
    return { zUp: true, unit: /\bmm\b|millimet/i.test(head) ? 'mm' : '', parts: restyle([{ name: '', object: mesh }], () => undefined) };
  },
  async '3mf'(file) {
    const [{ ThreeMFLoader }, { unzipSync, strFromU8 }] = await Promise.all([
      import('three/examples/jsm/loaders/3MFLoader.js'), import('three/examples/jsm/libs/fflate.module.js'),
    ]);
    const models = Object.values(unzipSync(new Uint8Array(file), { filter: ({ name }) => /^\/?3D\/[^/]*\.model$/i.test(name) }));
    const unit = /<model\b[^>]*\sunit="(\w+)"/.exec(models.length ? strFromU8(models[0].subarray(0, 4096)) : '')?.[1] ?? 'millimeter';
    const scene = new ThreeMFLoader(onlyItself()).parse(file);
    return {
      zUp: true, unit: UNITS_3MF[unit] ?? '',
      parts: restyle(apart(scene), (material) => (material.name === Loader.DEFAULT_MATERIAL_NAME ? undefined : material.color)),
    };
  },
  async obj(file) {
    const { OBJLoader } = await import('three/examples/jsm/loaders/OBJLoader.js');
    // Its colours are in a second file, which an answer does not name.
    return { zUp: false, unit: '', parts: restyle(apart(new OBJLoader(onlyItself()).parse(new TextDecoder().decode(file))), () => undefined) };
  },
  async glb(file) {
    const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
    const { scene } = await new GLTFLoader(onlyItself()).parseAsync(file, '');
    return { zUp: false, unit: 'm', painted: true, parts: apart(scene) };
  },
};

const trianglesOf = ({ geometry }: Mesh) => (geometry.index?.count ?? geometry.getAttribute('position')?.count ?? 0) / 3;

/** The colour that covers most of a part. */
function mainColor(meshes: Mesh[]): Color {
  let best: { color: Color; count: number } | null = null;
  for (const mesh of meshes) {
    const materials = [mesh.material].flat() as Array<Material & { color?: Color }>;
    const counts = materials.map((_, i) => (materials.length === 1 ? trianglesOf(mesh)
      : mesh.geometry.groups.reduce((sum, group) => sum + (group.materialIndex === i ? group.count / 3 : 0), 0)));
    materials.forEach((material, i) => {
      if (material.color && (!best || counts[i] > best.count)) best = { color: material.color, count: counts[i] };
    });
  }
  return (best as { color: Color } | null)?.color ?? new Color(PLAIN);
}

/** What the stencil says of a pixel where a cut face shows; 0 is everything else. */
const CUT = 1;

/**
 * Dark lines along the sharp edges, except those between faces that both look away, and those on a cut face. The surfaces they lie
 * on would hide half of them, so they come a few pixels nearer (`pull`, as a part of their distance; the stage knows how much).
 */
function edgeMaterial(): LineBasicMaterial {
  const material = new LineBasicMaterial({ color: 0x18202b, transparent: true, opacity: 0.4, stencilWrite: true, stencilFunc: NotEqualStencilFunc, stencilRef: CUT });
  material.userData.pull = { value: 0 };
  material.onBeforeCompile = (shader) => {
    shader.uniforms.pull = material.userData.pull;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 one;\nattribute vec3 other;\nuniform float pull;\nvarying float towards;')
      .replace('#include <project_vertex>', `#include <project_vertex>
        towards = max(dot(normalMatrix * one, -mvPosition.xyz), dot(normalMatrix * other, -mvPosition.xyz));
        gl_Position = projectionMatrix * vec4(mvPosition.xyz * (1.0 - pull), 1.0);`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float towards;')
      .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (towards <= 0.0) discard;');
  };
  return material;
}

function edgesOf({ points, one, other }: SharpEdges): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(points, 3));
  geometry.setAttribute('one', new BufferAttribute(one, 3));
  geometry.setAttribute('other', new BufferAttribute(other, 3));
  return geometry;
}

/** Hatched, as cut faces are on a drawing. Where two parts touch, the inside of the one is seen, not the outside of the other. */
function cutFace(color: Color): MeshBasicMaterial {
  const material = new MeshBasicMaterial({
    color: color.clone().multiplyScalar(0.8), side: BackSide, polygonOffset: true, polygonOffsetUnits: -8,
    stencilWrite: true, stencilRef: CUT, stencilZPass: ReplaceStencilOp,
  });
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>',
      '#include <opaque_fragment>\nif (mod(gl_FragCoord.x + gl_FragCoord.y, 9.0) < 2.0) gl_FragColor.rgb *= 0.6;');
  };
  return material;
}

function build({ parts: raw, unit, zUp, painted }: Raw): Model {
  const lines = edgeMaterial();
  const root = new Group();
  if (zUp) root.rotation.x = -Math.PI / 2;
  const whole = new Box3();
  const found = raw.map(({ name, object }) => {
    const node = new Group();
    node.add(object);
    node.updateMatrixWorld(true);
    return { name, node, meshes: meshesOf(object), box: new Box3().setFromObject(node, true) };
  }).filter(({ box }) => !box.isEmpty());
  if (!found.length) throw new Error();
  for (const { box } of found) whole.union(box);

  const middle = whole.getCenter(new Vector3());
  root.position.copy(middle).applyQuaternion(root.quaternion).negate();
  root.updateMatrix();
  const ways = waysOut(found.map(({ box }) => ({ min: box.min.toArray(), max: box.max.toArray() })), zUp ? 2 : 1);
  const triangles = Math.round(found.flatMap(({ meshes }) => meshes).reduce((sum, mesh) => sum + trianglesOf(mesh), 0));
  const surfaces = new Set<Material>();
  const insides: Mesh[] = [];
  const parts = found.map(({ name, node, meshes, box }, i): ModelPart => {
    const color = mainColor(meshes);
    const inside = cutFace(color);
    for (const mesh of meshes) {
      mesh.castShadow = mesh.receiveShadow = true;
      for (const material of [mesh.material].flat()) {
        material.clipShadows = true;
        // What the light does not reach throws the shadow: a lit surface then has no speckles of its own.
        material.shadowSide = BackSide;
        Object.assign(material, { stencilWrite: true, stencilRef: 0, stencilZPass: ReplaceStencilOp });
        surfaces.add(material);
      }
      if ((mesh as InstancedMesh).isInstancedMesh || (mesh as SkinnedMesh).isSkinnedMesh) continue;
      const back = new Mesh(mesh.geometry, inside);
      back.visible = false;
      insides.push(back);
      mesh.add(back);
      if (painted || triangles > LINES_UP_TO) continue;
      const { attributes, index, userData } = mesh.geometry;
      const edges = sharpEdges(attributes.position.array, index?.array ?? null, EDGE_ANGLE, userData.faceOf);
      mesh.add(new LineSegments(edgesOf(edges), lines));
      // What nobody sees would still show as dots, where a wall is thin.
      if (edges.solid) for (const material of [mesh.material].flat()) material.side = FrontSide;
    }
    root.add(node);
    return {
      name, node, meshes, color: `#${color.getHexString()}`,
      away: new Vector3(...ways[i]), box: box.clone().applyMatrix4(root.matrix),
    };
  });
  const [x, y, z] = whole.getSize(new Vector3()).toArray();
  return {
    root, parts, unit, triangles, surfaces: [...surfaces], insides, lines,
    size: zUp ? [x, y, z] : [x, z, y],
    dispose() {
      root.traverse((node) => {
        const { geometry, material } = node as Mesh;
        geometry?.dispose();
        for (const one of material ? [material].flat() : []) {
          for (const value of Object.values(one)) if ((value as Texture | null)?.isTexture) (value as Texture).dispose();
          one.dispose();
        }
      });
    },
  };
}

/** Reads a file into what the stage draws. Throws what the reader of its format throws. */
export async function readModel(file: Blob, format: ModelFormat, signal: AbortSignal): Promise<Model> {
  const raw = await READERS[format](await file.arrayBuffer(), signal);
  signal.throwIfAborted();
  return build(raw);
}
