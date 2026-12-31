import {
  Box3, DirectionalLight, FrontSide, Mesh, NeutralToneMapping, PCFShadowMap, PerspectiveCamera, Plane, PlaneGeometry, PMREMGenerator, Raycaster,
  Scene, ShadowMaterial, Vector2, Vector3, WebGLRenderer, type Material, type Side,
} from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { Look } from './look';
import { axes, FIELD_OF_VIEW, fitDistance, nearness, type Orbit } from './orbit.logic';
import type { Model } from './readModel';

/** From above, the left and the front: the three sides that show at first are of different brightness. */
const LIGHT = new Vector3(-0.38, 1, 0.5).normalize();
/** Towards whoever cuts: from the right, the front, above. */
const CUTS = { width: new Vector3(-1, 0, 0), depth: new Vector3(0, 0, -1), height: new Vector3(0, -1, 0) };

/** By how many pixels the lines are nearer than the surfaces they lie on. */
const LINES_NEARER = 3;

/** The way each surface was meant to be seen; a model that is cut open shows its fronts only, and its insides filled. */
const sides = new WeakMap<Material, Side>();

class Stage {
  readonly renderer = new WebGLRenderer({ antialias: true, alpha: true, stencil: true });
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera((FIELD_OF_VIEW * 180) / Math.PI);
  private readonly light = new DirectionalLight(0xffffff, 2.1);
  private readonly floor = new Mesh(new PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new ShadowMaterial({ opacity: 0.16 }));
  private readonly plane = new Plane();
  private readonly caster = new Raycaster();
  private shadowsOf: { model: Model; look: Look } | null = null;

  constructor() {
    const { renderer, scene, light, floor } = this;
    renderer.toneMapping = NeutralToneMapping;
    renderer.localClippingEnabled = true;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.setScissorTest(true);
    const studio = new PMREMGenerator(renderer);
    scene.environment = studio.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.62;
    studio.dispose();
    light.castShadow = true;
    light.shadow.mapSize.set(2048, 2048);
    light.shadow.radius = 7;
    floor.receiveShadow = true;
    scene.add(light, light.target, floor);
  }

  /** Puts the parts, the cut and the camera where they belong. */
  private aim(model: Model, orbit: Orbit, look: Look, width: number, height: number): { all: Box3; reach: number; distance: number } {
    const { camera, plane } = this;
    const all = new Box3();
    model.parts.forEach((part, i) => {
      part.node.visible = !look.hidden.has(i);
      part.node.position.copy(part.away).multiplyScalar(look.apart);
      all.union(part.box.clone().translate(part.node.position.clone().applyQuaternion(model.root.quaternion)));
    });
    const reach = all.getSize(new Vector3()).length() / 2;
    const { cut } = look;
    if (cut) {
      const normal = CUTS[cut.side];
      const [from, to] = [all.max.dot(normal), all.min.dot(normal)].sort((a, b) => a - b);
      plane.set(normal, -(from + (to - from) * cut.depth));
    }

    const span = all.max.clone().max(all.min.clone().negate()).multiplyScalar(2);
    const distance = fitDistance([span.x, span.y, span.z], width / height);
    const target = new Vector3(...orbit.target);
    const from = distance - nearness(orbit);
    camera.position.set(...axes(orbit).back).multiplyScalar(from).add(target);
    camera.lookAt(target);
    camera.aspect = width / height;
    camera.zoom = orbit.zoom;
    camera.near = Math.max(from / 100, distance - reach * 2.5);
    camera.far = distance + reach * 4;
    camera.updateProjectionMatrix();
    return { all, reach, distance };
  }

  /** How much nearer than the target the model is there (pixels from the middle of the view); null where there is nothing. */
  nearerAt(model: Model, orbit: Orbit, look: Look, x: number, y: number, width: number, height: number): number | null {
    const { camera, caster, plane } = this;
    this.aim(model, orbit, look, width, height);
    camera.updateMatrixWorld();
    model.root.updateMatrixWorld(true);
    caster.setFromCamera(new Vector2((2 * x) / width, (-2 * y) / height), camera);
    const cutFaces = new Set<unknown>(look.cut ? model.insides : []);
    const shown = model.parts.flatMap(({ meshes }, i) => (look.hidden.has(i) ? [] : [...meshes, ...meshes.flatMap(({ children }) => children.filter((child) => cutFaces.has(child)))]));
    const hit = caster.intersectObjects(shown, false).find(({ point }) => !look.cut || plane.distanceToPoint(point) >= 0);
    if (!hit) return null;
    // Whoever sees an inside looks through the cut face.
    const point = (cutFaces.has(hit.object) && caster.ray.intersectPlane(plane, new Vector3())) || hit.point;
    return point.sub(new Vector3(...orbit.target)).dot(new Vector3(...axes(orbit).back));
  }

  /** Says how far in front of the model's middle the camera stands. */
  draw(model: Model, orbit: Orbit, look: Look, canvas: HTMLCanvasElement, width: number, height: number, density: number): number {
    const { renderer, scene, camera, light, floor, plane } = this;
    const [w, h] = [Math.max(1, Math.round(width * density)), Math.max(1, Math.round(height * density))];
    // One drawing surface for all models of the page: browsers allow only a few. It is as large as the largest picture so far.
    const surface = renderer.domElement;
    if (surface.width < w || surface.height < h) renderer.setSize(Math.max(surface.width, w), Math.max(surface.height, h), false);
    renderer.setViewport(0, 0, w, h);
    renderer.setScissor(0, 0, w, h);

    const { all, reach, distance } = this.aim(model, orbit, look, width, height);
    const { cut } = look;
    for (const material of [...model.surfaces, model.lines, ...model.insides.map((mesh) => mesh.material as Material)]) material.clippingPlanes = cut ? [plane] : null;
    for (const material of model.surfaces) {
      if (!sides.has(material)) sides.set(material, material.side);
      const side = cut ? FrontSide : sides.get(material)!;
      if (material.side !== side) { material.side = side; material.needsUpdate = true; }
    }
    for (const mesh of model.insides) mesh.visible = Boolean(cut);

    light.target.position.copy(all.getCenter(new Vector3()));
    light.position.copy(LIGHT).multiplyScalar(reach * 3).add(light.target.position);
    light.target.updateMatrixWorld();
    Object.assign(light.shadow.camera, { left: -reach * 1.5, right: reach * 1.5, top: reach * 1.5, bottom: -reach * 1.5, near: reach, far: reach * 5.5 });
    light.shadow.camera.updateProjectionMatrix();
    light.shadow.normalBias = reach * 0.003;
    floor.position.set(light.target.position.x, all.min.y - reach * 0.002, light.target.position.z);
    floor.scale.setScalar(reach * 8);

    model.lines.userData.pull.value = (LINES_NEARER * 2 * Math.tan(FIELD_OF_VIEW / 2)) / (orbit.zoom * h);

    if (this.shadowsOf?.model !== model || this.shadowsOf.look !== look) {
      renderer.shadowMap.needsUpdate = true;
      this.shadowsOf = { model, look };
    }
    scene.add(model.root);
    try { renderer.render(scene, camera); } finally { scene.remove(model.root); }

    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const picture = canvas.getContext('2d')!;
    const backdrop = picture.createLinearGradient(0, 0, 0, h);
    backdrop.addColorStop(0, '#f6f7f9');
    backdrop.addColorStop(1, '#d5dae1');
    picture.fillStyle = backdrop;
    picture.fillRect(0, 0, w, h);
    picture.drawImage(surface, 0, surface.height - h, w, h, 0, 0, w, h);
    return distance;
  }
}

let stage: Stage | null = null;

/** Throws where the browser has no WebGL. */
export function drawModel(...picture: Parameters<Stage['draw']>): number {
  if (!stage) {
    const fresh = new Stage();
    // The graphics card was taken away (sleep, driver): pictures stay as they are, and the next one starts anew.
    fresh.renderer.domElement.addEventListener('webglcontextlost', () => { if (stage === fresh) stage = null; }, { once: true });
    stage = fresh;
  }
  return stage.draw(...picture);
}

export function nearerAt(...spot: Parameters<Stage['nearerAt']>): number | null {
  return stage?.nearerAt(...spot) ?? null;
}
