/** The kinds of 3D files that AWB shows. A Runtime Host hands out the same ones (`session-local-image.ts` in the manager). */
export type ModelFormat = 'step' | 'stl' | '3mf' | 'glb' | 'obj';

const FORMATS = new Map<string, ModelFormat>([['step', 'step'], ['stp', 'step'], ['stl', 'stl'], ['3mf', '3mf'], ['glb', 'glb'], ['obj', 'obj']]);

/** By the end of a file name or path. */
export function modelFormatOf(path: string): ModelFormat | null {
  const extension = /\.([a-z0-9]+)$/i.exec(path.trim().split(/[?#]/, 1)[0])?.[1];
  return (extension && FORMATS.get(extension.toLowerCase())) || null;
}

/** Width × depth × height, rounded to what somebody would measure: 179.98 mm of a round part is 180. */
export function sizeLabel(size: readonly number[], unit: string, locale?: string): string {
  const digits = Math.max(...size) < 10 ? 2 : 1;
  const numbers = size.map((value) => value.toLocaleString(locale, { maximumFractionDigits: digits }));
  return `${numbers.join(' × ')}${unit ? ` ${unit}` : ''}`;
}
