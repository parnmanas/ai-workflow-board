type Rgb = [number, number, number];

/** A body of a STEP file in millimetres. Colours are linear, 0 to 1. */
export interface StepMesh {
  name: string;
  color?: Rgb;
  position: Float32Array;
  normal?: Float32Array;
  index: Uint32Array;
  /** Triangles `first` to `last` belong to one face, which may have a colour of its own. */
  faces: Array<{ first: number; last: number; color: Rgb | null }>;
}

function read(file: ArrayBuffer, signal: AbortSignal): Promise<StepMesh[]> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    // One for each file: its memory only grows, and there is no other way to stop it.
    const worker = new Worker(new URL('./step.worker.js', import.meta.url));
    const end = () => { worker.terminate(); signal.removeEventListener('abort', stop); };
    const stop = () => { end(); reject(signal.reason); };
    signal.addEventListener('abort', stop, { once: true });
    worker.onmessage = ({ data }: MessageEvent<{ meshes?: StepMesh[]; error?: string }>) => {
      end();
      if (data.meshes) resolve(data.meshes); else reject(new Error(data.error));
    };
    worker.onerror = (event) => { end(); reject(new Error(event.message)); };
    worker.postMessage(file, [file]);
  });
}

let last: Promise<unknown> = Promise.resolve();

/** One after the other: each needs a lot of memory for a moment. */
export function readStep(file: ArrayBuffer, signal: AbortSignal): Promise<StepMesh[]> {
  const mine = last.then(() => read(file, signal));
  last = mine.catch(() => undefined);
  return mine;
}
