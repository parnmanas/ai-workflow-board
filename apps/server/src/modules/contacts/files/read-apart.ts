import { HttpException, Logger } from '@nestjs/common';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { PeopleFile } from './people-file';
import type { ColumnField } from './people-table';

/** Far more than 20,000 people with their pictures need. */
const MAX_HEAP_MB = 768;
const MAX_MS = 60_000;
const logger = new Logger('Contacts');

/** What read-worker.ts is given, and what it answers. */
export interface ReadTask { bytes: Uint8Array; chosen?: Map<number, ColumnField> }
export type ReadAnswer = { file: PeopleFile } | { refused: string; status: number };

/** The file being read. One after the other: each may take a good part of the memory. */
let last: Promise<unknown> = Promise.resolve();

/**
 * Reads an address book in a thread of its own. Files come from strangers, and a small one can be made to fill the memory or to
 * keep its reader busy for minutes: then only that thread ends, and the server goes on.
 */
export function readApart(bytes: Buffer, chosen?: Map<number, ColumnField>, limits = { heapMb: MAX_HEAP_MB, ms: MAX_MS }): Promise<PeopleFile> {
  const run = last.then(() => new Promise<PeopleFile>((resolve, reject) => {
    const worker = new Worker(join(__dirname, 'read-worker.js'), { workerData: { bytes, chosen } satisfies ReadTask, resourceLimits: { maxOldGenerationSizeMb: limits.heapMb } });
    // Never the error's own text: it can quote the file.
    const fail = (reason: string) => { logger.warn(`contacts file not read: ${reason}`); reject(new HttpException('contact_file_unreadable', 400)); };
    const timer = setTimeout(() => { fail('time'); void worker.terminate(); }, limits.ms);
    worker.once('message', (answer: ReadAnswer) => 'file' in answer ? resolve(answer.file) : reject(new HttpException(answer.refused, answer.status)));
    worker.once('error', (error: NodeJS.ErrnoException) => fail(error?.code ?? 'error'));
    worker.once('exit', () => { clearTimeout(timer); reject(new HttpException('contact_file_unreadable', 400)); });
  }));
  last = run.catch(() => {});
  return run;
}
