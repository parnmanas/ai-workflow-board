import { inflateRawSync } from 'node:zlib';
import { XMLParser } from 'fast-xml-parser';

/**
 * Reads the cells of a spreadsheet somebody uploads (.xlsx). Only values: formulas give their last result and nothing is run.
 * The npm build of SheetJS has known holes that are only fixed outside npm, and the rest of a spreadsheet library is not needed.
 */
export interface SheetCells { name: string; rows: string[][] }
export class XlsxReadError extends Error {}

/** No sheet of contacts is larger, and a small file that unpacks to more is an attack. */
const MAX_PART = 100 * 1024 * 1024;
export const MAX_COLUMNS = 200;
/** Contacts are on one of the first sheets. */
const MAX_SHEETS = 30;

function unzip(file: Buffer): Map<string, () => Buffer> {
  const end = file.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new XlsxReadError('no_zip');
  const parts = new Map<string, () => Buffer>();
  let at = file.readUInt32LE(end + 16);
  let left = MAX_PART;
  for (let n = file.readUInt16LE(end + 10); n > 0; n--) {
    if (file.readUInt32LE(at) !== 0x02014b50) throw new XlsxReadError('bad_zip');
    const [flags, method, size] = [file.readUInt16LE(at + 8), file.readUInt16LE(at + 10), file.readUInt32LE(at + 20)];
    const [nameSize, extraSize, noteSize, local] = [file.readUInt16LE(at + 28), file.readUInt16LE(at + 30), file.readUInt16LE(at + 32), file.readUInt32LE(at + 42)];
    const name = file.toString('utf8', at + 46, at + 46 + nameSize).replace(/^\//, '');
    parts.set(name, () => {
      if (flags & 1) throw new XlsxReadError('encrypted');
      const from = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28);
      const packed = file.subarray(from, from + size);
      // Counted each time: many sheets can name the same part.
      if (left <= 0) throw new XlsxReadError('too_large');
      const bytes = method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: left });
      left -= bytes.length;
      return bytes;
    });
    at += 46 + nameSize + extraSize + noteSize;
  }
  return parts;
}

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', textNodeName: '#', parseTagValue: false, parseAttributeValue: false, trimValues: false, removeNSPrefix: true, processEntities: true });
const many = <T>(value: T | T[] | undefined): T[] => value === undefined || (value as unknown) === '' ? [] : Array.isArray(value) ? value : [value];
const textOf = (node: any): string => node === undefined || node === null ? '' : typeof node === 'object' ? String(node['#'] ?? '') : String(node);
/** Text with several fonts comes in runs; how kanji are read stands beside them and is no part of the text. */
const richText = (node: any): string => node?.r !== undefined ? many(node.r).map((run: any) => textOf(run?.t)).join('') : textOf(node?.t);

/** Sheets are long: one row or string after the other is parsed, never the whole part. */
function* elements(xml: string, tag: string): Generator<any> {
  const open = new RegExp(`<(?:[\\w.-]+:)?${tag}(?=[\\s/>])`, 'g');
  const close = new RegExp(`</(?:[\\w.-]+:)?${tag}\\s*>`, 'g');
  for (let found = open.exec(xml); found; found = open.exec(xml)) {
    const head = xml.indexOf('>', found.index);
    if (head < 0) return;
    let end = head + 1;
    if (xml[head - 1] !== '/') {
      close.lastIndex = head;
      if (!close.exec(xml)) return;
      end = close.lastIndex;
    }
    yield parser.parse(xml.slice(found.index, end))[tag];
    open.lastIndex = end;
  }
}

function columnOf(reference: string | undefined, next: number): number {
  const letters = /^[A-Z]+/.exec(reference ?? '')?.[0];
  return letters ? [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1 : next;
}

/** Excel counts days from 1899-12-30. */
export function excelDay(serial: number): string {
  return serial > 0 && serial < 2_958_466 ? new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000).toISOString().slice(0, 10) : '';
}

/** Which cell styles show a number as a day. */
function dayStyles(xml: string): Set<number> {
  const styles = parser.parse(xml).styleSheet ?? {};
  const own = new Map(many<any>(styles.numFmts?.numFmt).map(format => [Number(format['@numFmtId']), String(format['@formatCode'] ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')]));
  const days = new Set<number>();
  many<any>(styles.cellXfs?.xf).forEach((format, index) => {
    const id = Number(format['@numFmtId'] ?? 0);
    if ((id >= 14 && id <= 17) || id === 22 || (id >= 27 && id <= 36) || (id >= 50 && id <= 58) || /[yd年月日]/i.test(own.get(id) ?? '')) days.add(index);
  });
  return days;
}

export function readXlsx(file: Buffer, maxRows = 50_000): SheetCells[] {
  try {
    const parts = unzip(file);
    const read = (name: string) => {
      const xml = parts.get(name)?.().toString('utf8') ?? '';
      // No spreadsheet program writes one, and entities of a document type can grow without end.
      if (/<!DOCTYPE/i.test(xml.slice(0, 2000))) throw new XlsxReadError('unreadable');
      return xml;
    };
    const workbook = parser.parse(read('xl/workbook.xml')).workbook;
    if (!workbook) throw new XlsxReadError('no_workbook');
    const targets = new Map(many<any>(parser.parse(read('xl/_rels/workbook.xml.rels')).Relationships?.Relationship).map(link => [String(link['@Id']), String(link['@Target'])]));
    const shared = [...elements(read('xl/sharedStrings.xml'), 'si')].map(richText);
    const days = dayStyles(read('xl/styles.xml'));
    return many<any>(workbook.sheets?.sheet).filter(sheet => !/hidden/i.test(sheet['@state'] ?? '')).slice(0, MAX_SHEETS).map(sheet => {
      const target = targets.get(String(sheet['@id'])) ?? '';
      const rows: string[][] = [];
      for (const row of elements(read(target.startsWith('/') ? target.slice(1) : `xl/${target}`), 'row')) {
        const cells: string[] = [];
        let next = 0;
        for (const cell of many<any>(row?.c)) {
          const column = columnOf(cell['@r'], next);
          next = column + 1;
          if (column >= MAX_COLUMNS) continue;
          // Excel leaves the kind of a number out, LibreOffice writes it.
          const [kind, value] = [cell['@t'] ?? 'n', textOf(cell.v)];
          cells[column] = kind === 's' ? shared[Number(value)] ?? '' : kind === 'inlineStr' ? richText(cell.is) : kind === 'e' ? ''
            : kind === 'n' && value && days.has(Number(cell['@s'] ?? -1)) ? excelDay(Number(value)) || value
            // 1.0E+10 is a number nobody meant to write like that: a phone number that Excel took for a quantity.
            : kind === 'n' && /e\+/i.test(value) ? Number(value).toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 0 }) : value;
        }
        rows.push(Array.from(cells, cell => cell ?? ''));
        if (rows.length >= maxRows) break;
      }
      return { name: String(sheet['@name'] ?? ''), rows };
    });
  } catch (error) {
    if (error instanceof XlsxReadError) throw error;
    throw new XlsxReadError('unreadable');
  }
}
