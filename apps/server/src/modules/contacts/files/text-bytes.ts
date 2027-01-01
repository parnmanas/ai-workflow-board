import * as iconv from 'iconv-lite';

/**
 * The text of a file whose encoding nobody tells: UTF-8 when it is valid UTF-8, otherwise `fallback`. Excel in Korea and old
 * phones write CP949; the TextDecoder of Node knows only the smaller EUC-KR and loses names such as 뷁.
 */
export function decodeText(bytes: Buffer, fallback = 'cp949'): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return iconv.decode(bytes, 'utf-16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return iconv.decode(bytes, 'utf-16be');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return iconv.decode(bytes, fallback); }
}

/** An encoding a file names, or CP949 when it names none or one that nobody knows. */
export function knownEncoding(name: string | undefined): string {
  const asked = (name ?? '').trim().replace(/^(?:euc-?kr|ks_?c_?5601.*|ms949|uhc)$/i, 'cp949');
  return asked && iconv.encodingExists(asked) ? asked : 'cp949';
}
