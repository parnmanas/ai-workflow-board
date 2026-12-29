import { decryptBytes, encryptBytes } from '../../services/encryption.service';

const SEALED = 'encb:';

/** Bytes of a memo's file as stored text: base64, encrypted first when the memo is locked. */
export function packBytes(bytes: Buffer, sealed: boolean): string {
  return sealed ? SEALED + encryptBytes(bytes).toString('base64') : bytes.toString('base64');
}

export function unpackBytes(data: string): Buffer {
  return data.startsWith(SEALED) ? decryptBytes(Buffer.from(data.slice(SEALED.length), 'base64')) : Buffer.from(data, 'base64');
}

export const isSealed = (data: string) => data.startsWith(SEALED);
