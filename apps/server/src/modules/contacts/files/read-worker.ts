import { HttpException } from '@nestjs/common';
import { parentPort, workerData } from 'node:worker_threads';
import { readPeopleFile } from './people-file';
import type { ReadAnswer, ReadTask } from './read-apart';

/** The thread in which read-apart.ts has a file read. What is no refusal of ours ends the thread, and the file counts as unreadable. */
const answer = (): ReadAnswer => {
  const { bytes, chosen } = workerData as ReadTask;
  try { return { file: readPeopleFile(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), chosen) }; }
  catch (error) { if (error instanceof HttpException) return { refused: error.message, status: error.getStatus() }; throw error; }
};
parentPort?.postMessage(answer());
