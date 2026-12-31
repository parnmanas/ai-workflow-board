import type { ModelFormat } from './modelFormat';
import type { Model } from './readModel';

/** How many models stay ready to turn. The others keep their picture, and are read again when somebody touches them. */
const KEEP = 4;
const KEEP_TRIANGLES = 3_000_000;

type Engine = typeof import('./engine');
let loading: Promise<Engine> | null = null;
let engine: Engine | null = null;
function loadEngine(): Promise<Engine> {
  loading ??= import('./engine').then((loaded) => (engine = loaded), (error) => { loading = null; throw error; });
  return loading;
}

interface Entry { model: Promise<Model>; ready?: Model; drawn?: boolean; stop: AbortController }
/** By the address of the file (a blob URL); what was shown longest ago stands first. */
const entries = new Map<string, Entry>();

function tidy() {
  const ready = [...entries].filter(([, entry]) => entry.ready && entry.drawn);
  let triangles = ready.reduce((sum, [, entry]) => sum + entry.ready!.triangles, 0);
  while (ready.length > 1 && (ready.length > KEEP || triangles > KEEP_TRIANGLES)) {
    const [src, entry] = ready.shift()!;
    triangles -= entry.ready!.triangles;
    dropModel(src);
  }
}

export function getModel(src: string, format: ModelFormat): Promise<Model> {
  const known = entries.get(src);
  if (known) {
    entries.delete(src);
    entries.set(src, known);
    return known.model;
  }
  const stop = new AbortController();
  const { signal } = stop;
  const read = async () => {
    const [{ readModel }, file] = await Promise.all([loadEngine(), fetch(src, { signal }).then((response) => response.blob())]);
    const model = await readModel(file, format, signal);
    if (signal.aborted) { model.dispose(); throw signal.reason; }
    entry.ready = model;
    tidy();
    return model;
  };
  const entry: Entry = { stop, model: read() };
  entry.model.catch(() => { if (entries.get(src) === entry) entries.delete(src); });
  entries.set(src, entry);
  return entry.model;
}

type WithoutModel<Call extends (...args: any[]) => unknown> = Parameters<Call> extends [Model, ...infer Rest] ? Rest : never;
type Picture = WithoutModel<Engine['drawModel']>;

/**
 * Draws the model and says how far in front of its middle the camera stands. `null`: it has to be read first, or again
 * (`getModel`). Throws where the browser has no WebGL.
 */
export function drawIfReady(src: string, ...picture: Picture): number | null {
  const entry = entries.get(src);
  if (!entry?.ready || !engine) return null;
  entry.drawn = true;
  return engine.drawModel(entry.ready, ...picture);
}

/** How much nearer than the target the model is at a point of the view; `null` where there is nothing, or no model to ask. */
export function nearerAt(src: string, ...spot: WithoutModel<Engine['nearerAt']>): number | null {
  const model = entries.get(src)?.ready;
  return model && engine ? engine.nearerAt(model, ...spot) : null;
}

/** Its file is gone, or others need the room. */
export function dropModel(src: string): void {
  const entry = entries.get(src);
  entries.delete(src);
  entry?.stop.abort();
  entry?.ready?.dispose();
}
