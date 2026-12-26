// CLI 기록 파일(jsonl)을 **바이트 위치를 알고** 읽는 줄 리더 — 앞으로도, 끝에서부터 거꾸로도 읽는다.
//
// `node:readline` 을 쓰지 않는 이유: (a) 줄이 파일의 어디에 있는지 알려 주지 않아 "여기서부터 이어 읽기" 를 할 수 없고
// (b) 거꾸로 읽지 못하며 (c) U+2028/U+2029 도 줄 끝으로 봐서, 글에 그 문자가 든 기록(JSON 은 이스케이프하지 않는다)을
// 두 동강 내 잃는다. 여기서는 줄바꿈(0x0A)에서만 자른다 — UTF-8 문자가 갈리지 않는다.
//
// 메모리: 조각 하나(4MiB 이하)와 지금 푸는 줄 하나만 든다. 줄의 원문이 필요 없으면(머리만 보고 넘기는 줄) 담지 않는다.

import { open, type FileHandle } from 'node:fs/promises';

const FORWARD_CHUNK_BYTES = 1024 * 1024;
const BACKWARD_CHUNK_MIN_BYTES = 64 * 1024;
const BACKWARD_CHUNK_MAX_BYTES = 4 * 1024 * 1024;
/** 줄의 종류를 가리는 데 보는 머리 길이. */
const LINE_HEAD_BYTES = 512;
/**
 * JSON 으로 풀 줄의 상한. 사람이 붙인 이미지 묶음의 상한(100MiB, base64 134MiB)이 한 줄에 들어가고도 남게 둔다. V8 문자열은
 * 512MiB 를 넘지 못하므로 상한 없이 읽으면 그런 줄 하나가 기록 전체를 못 열게 만든다.
 */
export const LINE_MAX_BYTES = 192 * 1024 * 1024;

const NEWLINE = 0x0a;

/** 읽는 데 쓴 시간. 요청마다 하나 — 오래 걸리면 읽는 쪽이 스스로 멈춘다(응답을 기다리던 서버는 이미 떠났다). */
export class ReadClock {
  readonly #startedAt = performance.now();
  elapsed(): number {
    return performance.now() - this.#startedAt;
  }
  passed(ms: number): boolean {
    return this.elapsed() >= ms;
  }
}

/** 파일의 줄 하나. 빈 줄은 내보내지 않는다. 다음 조각을 읽기 전까지만 쓸 수 있다(버퍼를 다시 쓴다). */
export class TranscriptLine {
  constructor(
    private readonly file: TranscriptFile,
    readonly offset: number,
    readonly length: number,
    private readonly data: Buffer | null,
    private readonly headBytes: Buffer,
  ) {}

  /** 줄의 머리(최대 512바이트) — 레코드 종류처럼 앞에 있는 ASCII 만 보는 용도다. */
  head(): string {
    return this.headBytes.toString('latin1');
  }

  /** 이 글자들이 줄에 있는가. 원문이 조각 안에 없는 긴 줄은 **모른다고 보고 true** 다 — 풀어서 확인한다. */
  mayInclude(ascii: string): boolean {
    return this.data ? this.data.includes(ascii, 0, 'latin1') : true;
  }

  get tooLong(): boolean {
    return this.length > LINE_MAX_BYTES;
  }

  /** JSON 객체로 푼다. JSON 이 아니거나(쓰는 중인 마지막 줄 등) 너무 길면 null. */
  async parse(): Promise<Record<string, any> | null> {
    if (this.tooLong) return null;
    const bytes = this.data ?? await this.file.read(this.offset, this.length);
    if (bytes.length !== this.length) return null;
    try {
      const value = JSON.parse(bytes.toString('utf8'));
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }
}

export class TranscriptFile {
  /** 읽은 바이트 수(같은 자리를 다시 읽은 것 포함) — 시험이 "전체를 읽지 않는다" 를 확인한다. */
  bytesRead = 0;

  private constructor(
    private readonly handle: FileHandle,
    /** 읽기 시작할 때의 크기. 그 뒤에 자란 부분은 보지 않는다 — 한 요청은 한 시점의 기록을 본다. */
    readonly size: number,
    readonly mtimeMs: number,
    readonly inode: string,
  ) {}

  static async open(path: string): Promise<TranscriptFile> {
    const handle = await open(path, 'r');
    try {
      const st = await handle.stat();
      return new TranscriptFile(handle, st.size, st.mtimeMs, `${st.dev}:${st.ino}`);
    } catch (err) {
      await handle.close().catch(() => undefined);
      throw err;
    }
  }

  close(): Promise<void> {
    return this.handle.close();
  }

  async read(offset: number, length: number, into?: Buffer): Promise<Buffer> {
    const want = Math.max(0, Math.min(length, this.size - offset));
    const buffer = into && into.length >= want ? into : Buffer.allocUnsafe(want);
    let done = 0;
    while (done < want) {
      const { bytesRead } = await this.handle.read(buffer, done, want - done, offset + done);
      if (!bytesRead) break; // 읽는 사이 잘렸다
      done += bytesRead;
    }
    this.bytesRead += done;
    return buffer.subarray(0, done);
  }

  /** `offset` 이 줄의 시작인가 — 남이 들고 있던 위치가 이 파일의 것인지 확인한다. */
  async isLineStart(offset: number): Promise<boolean> {
    if (offset === 0) return true;
    if (offset < 0 || offset > this.size) return false;
    return (await this.read(offset - 1, 1))[0] === NEWLINE;
  }

  /** `offset` 이 들어 있는 줄의 시작. `offset` 이 줄 시작이면 그대로다. */
  async lineStart(offset: number): Promise<number> {
    let end = Math.min(offset, this.size);
    let chunkBytes = BACKWARD_CHUNK_MIN_BYTES;
    while (end > 0) {
      const start = Math.max(0, end - chunkBytes);
      const chunk = await this.read(start, end - start);
      const at = chunk.lastIndexOf(NEWLINE);
      if (at !== -1) return start + at + 1;
      end = start;
      chunkBytes = Math.min(chunkBytes * 4, BACKWARD_CHUNK_MAX_BYTES);
    }
    return 0;
  }

  /** `from`(줄 시작)부터 `to` 앞에서 시작하는 줄까지, 조각마다 묶어서 낸다. */
  async *forward(from: number, to = this.size): AsyncGenerator<TranscriptLine[]> {
    const buffer = Buffer.allocUnsafe(FORWARD_CHUNK_BYTES);
    let pos = from;
    while (pos < to) {
      const chunk = await this.read(pos, FORWARD_CHUNK_BYTES, buffer);
      if (!chunk.length) return;
      const lines: TranscriptLine[] = [];
      let start = 0;
      while (pos + start < to) {
        const at = chunk.indexOf(NEWLINE, start);
        if (at === -1) break;
        if (at > start) lines.push(this.#line(pos + start, chunk.subarray(start, at)));
        start = at + 1;
      }
      if (start > 0) {
        // 조각 끝에 걸린 줄은 다음 조각에서 처음부터 다시 읽는다.
        if (lines.length) yield lines;
        pos += start;
        continue;
      }
      // 줄 하나가 조각보다 길다 — 끝을 찾을 때까지 담지 않고 훑고, 필요하면 그 줄만 따로 읽는다.
      const head = Buffer.from(chunk.subarray(0, LINE_HEAD_BYTES));
      const end = await this.#lineEnd(pos + chunk.length, buffer);
      yield [new TranscriptLine(this, pos, end - pos, null, head)];
      pos = end + 1;
    }
  }

  /** `to`(줄 시작 또는 파일 끝) 앞의 줄을 **뒤에서부터** 낸다. */
  async *backward(to: number): AsyncGenerator<TranscriptLine[]> {
    const buffer = Buffer.allocUnsafe(BACKWARD_CHUNK_MAX_BYTES);
    let chunkBytes = BACKWARD_CHUNK_MIN_BYTES;
    // 아직 시작을 못 본 줄의 끝(줄바꿈 자리, 파일 끝이면 파일 크기).
    let lineEnd = to;
    let end = to;
    while (end > 0) {
      const start = Math.max(0, end - chunkBytes);
      const chunk = await this.read(start, end - start, buffer);
      if (chunk.length !== end - start) return;
      const lines: TranscriptLine[] = [];
      let before = chunk.length;
      while (before > 0) {
        const at = chunk.lastIndexOf(NEWLINE, before - 1);
        if (at === -1) break;
        this.#pushBackward(lines, start, chunk, at + 1, lineEnd);
        lineEnd = start + at;
        before = at;
      }
      if (start === 0) this.#pushBackward(lines, 0, chunk, 0, lineEnd);
      if (lines.length) yield lines;
      end = start;
      chunkBytes = Math.min(chunkBytes * 4, BACKWARD_CHUNK_MAX_BYTES);
    }
  }

  #pushBackward(lines: TranscriptLine[], chunkStart: number, chunk: Buffer, at: number, lineEnd: number): void {
    const offset = chunkStart + at;
    const length = lineEnd - offset;
    if (length <= 0) return;
    const inChunk = at + length <= chunk.length;
    lines.push(inChunk
      ? this.#line(offset, chunk.subarray(at, at + length))
      : new TranscriptLine(this, offset, length, null, Buffer.from(chunk.subarray(at, Math.min(chunk.length, at + LINE_HEAD_BYTES)))));
  }

  #line(offset: number, data: Buffer): TranscriptLine {
    return new TranscriptLine(this, offset, data.length, data, data.subarray(0, LINE_HEAD_BYTES));
  }

  async #lineEnd(from: number, buffer: Buffer): Promise<number> {
    let pos = from;
    while (pos < this.size) {
      const chunk = await this.read(pos, buffer.length, buffer);
      if (!chunk.length) break;
      const at = chunk.indexOf(NEWLINE);
      if (at !== -1) return pos + at;
      pos += chunk.length;
    }
    return this.size;
  }
}
