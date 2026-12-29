import type { ApiError } from '../../api';
import { memoApi, memoProblem, type Memo, type MemoCard, type MemoFields, type MemoFile } from './memoApi';
import { MEMO_FILE_MAX_BYTES, uploadMemoFile } from './memoFiles';
import { isDone, mergeTexts, needsSplit, newCheck, newFile, readMemo, readTyped, writeMemo, type CheckPart, type FilePart, type MemoPart, type TextPart } from './memoText';

/** Saved after a pause in typing, or at the latest after the second time. */
const SAVE_AFTER_MS = 800;
const SAVE_AT_LEAST_MS = 5000;
const RETRY_AFTER_MS = 5000;
/** The server closes locked memos after this time without use (MEMO_OPEN_MS there). */
export const MEMO_OPEN_MS = 10 * 60_000;
const KEEP_OPEN_EVERY_MS = 2 * 60_000;

/** A file on its way. It is not part of the text until all of it has arrived. */
export interface UploadPart { kind: 'upload'; file: File; sent: number; error: string }
export type Block = (TextPart | CheckPart | FilePart | UploadPart) & { key: string };
export type MemoProps = Pick<MemoCard, 'color' | 'labels' | 'pinned' | 'locked' | 'state'>;
interface Words { title: string; body: string }

export interface EditingState extends MemoProps {
  /** `locked`: the memo password is needed first. `gone`: deleted elsewhere. */
  phase: 'loading' | 'open' | 'locked' | 'gone' | 'failed';
  /** Empty until something is worth saving. */
  id: string;
  title: string;
  blocks: Block[];
  files: Record<string, MemoFile>;
  edited: { at: string; by: string };
  save: 'idle' | 'waiting' | 'saving' | 'failed';
  /** Why the last save, or loading the memo, did not work. */
  error: string;
  /** What somebody else wrote into the same lines meanwhile. */
  conflict: Memo | null;
  /** Where the caret goes next; `seq` tells one request from the next. */
  focus: { key: string; at: number; seq: number } | null;
}

let lastKey = 0;
const withKey = <T extends MemoPart | UploadPart>(part: T) => ({ ...part, key: `b${++lastKey}` });
const isText = (block: Block | undefined): block is TextPart & { key: string } => block?.kind === 'text';
const same = (a: Words, b: Words) => a.title === b.title && a.body === b.body;
/** Text of one block in one line of the store: enough to see that two blocks say the same. */
const wordsOf = (part: MemoPart | UploadPart) => part.kind === 'upload' ? '' : writeMemo([part]);

/**
 * New blocks for a changed text. A block that is still there keeps its key, so the screen does not lose the caret or a playing
 * video: equal ones at both ends first, then what is left between them as long as it is of the same kind.
 */
function rekey(before: readonly Block[], parts: readonly MemoPart[]): Block[] {
  const next: (Block | null)[] = parts.map(() => null);
  let from = 0, end = 0;
  const equal = (a: Block, b: MemoPart) => a.kind === b.kind && wordsOf(a) === wordsOf(b) ? a : null;
  const alike = (a: Block, b: MemoPart) => a.kind === b.kind ? { ...b, key: a.key } : null;
  for (const keep of [equal, alike]) {
    const left = () => from + end < Math.min(before.length, parts.length);
    while (left() && (next[from] = keep(before[from], parts[from]))) from++;
    while (left() && (next[parts.length - 1 - end] = keep(before[before.length - 1 - end], parts[parts.length - 1 - end]))) end++;
  }
  return next.map((block, index) => block ?? withKey(parts[index]));
}

/**
 * One memo while it is open: it keeps what the person types, saves it shortly after, and finishes files that are still on their way
 * when the editor closes. The screen reads `state` and calls the methods.
 */
export class MemoEditing {
  state: EditingState;
  /** The words as the server has them; a save names their revision. */
  private base: Words & { revision: number } = { title: '', body: '', revision: 0 };
  /** Unsaved words from before the memo was closed by its lock. */
  private held: Words | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unsavedSince = 0;
  /** Saves follow each other, or the second one would name an old revision. */
  private saves: Promise<void> = Promise.resolve();
  private sending = false;
  private readonly uploads = new Map<string, AbortController>();
  private arriving: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private closesAt = 0;
  private keptAt = 0;

  /** `onSaved` tells the board; null: the memo is gone. */
  constructor(id: string, fresh: Partial<MemoProps & Words>, public onSaved: (id: string, memo: Memo | null) => void) {
    const { title = '', body = '', ...props } = fresh;
    this.state = {
      color: '', labels: [], pinned: false, locked: false, state: 'active', ...props,
      phase: id ? 'loading' : 'open', id, title, blocks: readMemo(body).map(withKey), files: {}, edited: { at: '', by: '' },
      save: 'idle', error: '', conflict: null, focus: null,
    };
    if (id) void this.load();
    else if (title || body) this.later();
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getState = () => this.state;
  private set(patch: Partial<EditingState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  // ─── Reading ───────────────────────────────────────────────────────────────

  /** Reads the memo, also again after its password was typed. */
  async load(): Promise<void> {
    try {
      const memo = await memoApi.get(this.state.id);
      const { base, held } = this;
      this.held = null;
      this.adopt(memo);
      if (held) this.join(memo, held, base);
    } catch (error) {
      const { status } = error as ApiError;
      this.set({ phase: status === 423 ? 'locked' : status === 404 ? 'gone' : 'failed', error: memoProblem(error) });
    }
  }

  /** Somebody changed this memo. What the person is typing goes first; the next save joins the two. */
  async refresh(revision: number): Promise<void> {
    await this.saves;
    if (this.state.phase !== 'open' || !this.state.id || revision < this.base.revision || (revision === this.base.revision && this.busy)) return;
    const memo = await memoApi.get(this.state.id).catch((error: ApiError) => {
      if (error.status === 423) this.lockUp();
      if (error.status === 404) this.set({ phase: 'gone' });
      return null;
    });
    if (!memo || this.state.phase !== 'open') return;
    if (this.dirty || memo.revision === this.base.revision) this.setProps(memo);
    else this.adopt(memo);
    this.onSaved(memo.id, memo);
  }

  /** Files on their way are not part of the text; they go below it. */
  private blocksFor(body: string): Block[] {
    const { blocks } = this.state;
    return [...rekey(blocks.filter(block => block.kind !== 'upload'), readMemo(body)), ...blocks.filter(block => block.kind === 'upload')];
  }

  /** The server's memo is the new base; `words` are the ones to show, when they are not the same. */
  private adopt(memo: Memo, words: Words = memo): void {
    this.base = { title: memo.title, body: memo.body, revision: memo.revision };
    this.set({
      phase: 'open', error: '', conflict: null, title: words.title, blocks: this.blocksFor(words.body),
      files: { ...this.state.files, ...Object.fromEntries(memo.files.map(file => [file.id, file])) },
    });
    this.setProps(memo);
    this.used();
  }

  private setProps({ color, labels, pinned, locked, state, edited_at: at, edited_by: by }: Memo): void {
    this.set({ color, labels, pinned, locked, state, edited: { at, by } });
  }

  // ─── Saving ────────────────────────────────────────────────────────────────

  /** The words as they are typed, with a space or an empty line at the end. */
  private get typed(): Words {
    return { title: this.state.title, body: writeMemo(this.state.blocks.filter((block): block is Exclude<Block, UploadPart> => block.kind !== 'upload')) };
  }
  get words(): Words {
    const { title, body } = this.typed;
    return { title: title.replace(/\s+/g, ' ').trim(), body: body.replace(/\s+$/, '') };
  }
  get dirty(): boolean { return !same(this.words, { title: this.base.title, body: this.base.body.replace(/\s+$/, '') }); }
  get empty(): boolean { return !this.words.title && !this.words.body.trim() && !this.missing.length; }
  /** Files that are not in the memo yet: on their way, or not arrived. */
  get missing(): string[] { return this.state.blocks.flatMap(block => block.kind === 'upload' ? [block.file.name] : []); }
  /** Something would be lost if the page closed now. */
  get busy(): boolean { return this.uploads.size > 0 || this.sending || !!this.held || (this.state.phase === 'open' && this.dirty); }

  private later(delay = SAVE_AFTER_MS): void {
    clearTimeout(this.timer);
    this.unsavedSince ||= Date.now();
    this.timer = setTimeout(() => void this.save(), Math.max(0, Math.min(delay, this.unsavedSince + SAVE_AT_LEAST_MS - Date.now())));
  }

  private edit(patch: Partial<EditingState>): void {
    this.set({ ...patch, ...(this.state.save === 'failed' ? {} : { save: 'waiting' as const }) });
    if (!this.state.conflict) this.later();
  }

  /** One round; `create` also saves a memo without words, for files that need one to belong to. */
  private save(create = false): Promise<void> {
    clearTimeout(this.timer);
    this.saves = this.saves.then(() => this.send(create)).finally(() => { this.sending = false; });
    return this.saves;
  }

  /** Saves now, until nothing is left or it does not work. */
  async flush(): Promise<void> {
    do await this.save(); while (this.state.save === 'waiting' && this.state.phase === 'open' && !this.state.conflict);
  }

  private async send(create: boolean): Promise<void> {
    if (this.state.phase !== 'open' || this.state.conflict) return;
    if (!this.dirty && !(create && !this.state.id)) { if (this.state.save !== 'idle') this.set({ save: 'idle', error: '' }); return; }
    this.sending = true;
    this.unsavedSince = 0;
    const words = this.words;
    const { id, color, labels, pinned, locked } = this.state, props = { color, labels, pinned, locked };
    this.set({ save: 'saving' });
    try {
      const memo = id ? await memoApi.update(id, { ...words, revision: this.base.revision }) : await memoApi.create({ ...words, ...props });
      this.base = { ...words, revision: memo.revision };
      this.used();
      this.set({ id: memo.id, save: this.dirty ? 'waiting' : 'idle', error: '', edited: { at: memo.edited_at, by: memo.edited_by } });
      this.onSaved(memo.id, memo);
      // A colour picked while the memo was being created.
      const late = id ? [] : (Object.keys(props) as (keyof typeof props)[]).filter(name => props[name] !== this.state[name]);
      if (late.length) await this.setProp(Object.fromEntries(late.map(name => [name, this.state[name]]))).catch(() => { /* It shows the old one again. */ });
    } catch (error) {
      const { status, code } = error as ApiError;
      if (code === 'memo_changed') await this.reconcile();
      else if (status === 423) this.lockUp();
      else if (status === 404) this.set({ phase: 'gone', save: 'idle' });
      else {
        this.set({ save: 'failed', error: memoProblem(error) });
        if (!status || status >= 500) this.later(RETRY_AFTER_MS);
      }
    }
  }

  /** The memo was changed elsewhere since it was read here. */
  private async reconcile(): Promise<void> {
    try { const theirs = await memoApi.get(this.state.id); this.join(theirs, this.typed); } catch (error) {
      this.set({ save: 'failed', error: memoProblem(error) });
      this.later(RETRY_AFTER_MS);
    }
  }

  private join(theirs: Memo, mine: Words, base: Words = this.base): void {
    const title = mine.title === base.title ? theirs.title : theirs.title === base.title || theirs.title === mine.title ? mine.title : null;
    const body = mergeTexts(base.body.replace(/\s+$/, ''), mine.body, theirs.body.replace(/\s+$/, ''));
    if (title === null || body === null) {
      if (!same(this.typed, mine)) this.set({ title: mine.title, blocks: this.blocksFor(mine.body) });
      return this.set({ conflict: theirs, save: 'failed' });
    }
    this.adopt(theirs, { title, body });
    this.edit({ save: 'waiting' });
  }

  /** Ends a conflict: the words on the screen replace the other ones, or the other way round. */
  resolve(mine: boolean): void {
    const { conflict } = this.state;
    if (!conflict) return;
    if (mine) {
      this.base = { title: conflict.title, body: conflict.body, revision: conflict.revision };
      this.edit({ conflict: null, save: 'waiting' });
      return;
    }
    this.adopt(conflict);
    this.set({ save: 'idle' });
  }

  /** The memo was deleted elsewhere, but its words are still here. */
  saveAsNew(): void {
    this.base = { title: '', body: '', revision: 0 };
    // Files belong to the deleted memo.
    this.edit({ id: '', phase: 'open', state: 'active', blocks: this.state.blocks.filter(block => block.kind !== 'file'), save: 'waiting' });
  }

  /** Colour, tags, pin, lock, archive and trash are saved at once and never collide with the words. */
  async setProp(fields: Partial<MemoProps>): Promise<void> {
    const before = Object.fromEntries(Object.keys(fields).map(name => [name, this.state[name as keyof MemoProps]]));
    this.set(fields);
    if (!this.state.id) return;
    try {
      const memo = await memoApi.update(this.state.id, fields as MemoFields);
      this.used();
      this.onSaved(memo.id, memo);
    } catch (error) {
      this.set(before);
      throw error;
    }
  }

  // ─── Lock ──────────────────────────────────────────────────────────────────

  private used(): void { this.closesAt = Date.now() + MEMO_OPEN_MS; this.keptAt = Date.now(); }

  /** The person did something here, so a locked memo stays open. */
  touch(): void {
    if (!this.state.locked || this.state.phase !== 'open' || this.closeIfIdle() || Date.now() - this.keptAt < KEEP_OPEN_EVERY_MS) return;
    this.used();
    void memoApi.keepLock().catch(() => { /* The next save says what is wrong. */ });
  }

  /** Nobody has used a locked memo for a while: its words leave the screen. */
  closeIfIdle(): boolean {
    if (!this.state.locked || !this.state.id || this.state.phase !== 'open' || Date.now() < this.closesAt) return false;
    this.lockUp();
    return true;
  }

  lockUp(): void {
    if (this.dirty) this.held = this.words;
    clearTimeout(this.timer);
    this.set({ phase: 'locked', blocks: this.state.blocks.filter(block => block.kind === 'upload'), files: {}, conflict: null, focus: null, save: 'idle' });
  }

  // ─── Blocks ────────────────────────────────────────────────────────────────

  private indexOf(key: string): number { return this.state.blocks.findIndex(block => block.key === key); }

  /** Texts next to each other become one, and the caret stays where it was. */
  private put(blocks: Block[], focus?: { key: string; at: number }): void {
    const tidy: Block[] = [];
    for (const block of blocks) {
      const last = tidy[tidy.length - 1];
      if (!isText(block) || !isText(last)) { tidy.push(block); continue; }
      if (focus?.key === block.key) focus = { key: last.key, at: last.text.length + 1 + focus.at };
      tidy[tidy.length - 1] = { ...last, text: `${last.text}\n${block.text}` };
    }
    this.edit({ blocks: tidy.length ? tidy : [withKey({ kind: 'text', text: '' } as TextPart)] });
    if (focus) this.focus(focus.key, focus.at);
  }

  setTitle(title: string): void { this.edit({ title: title.replace(/\n/g, ' ') }); }

  /** The text of a block changed; a line that has become a check row, or a new line in one, makes new blocks. */
  type(key: string, text: string, caret: number): void {
    const index = this.indexOf(key), block = this.state.blocks[index];
    if (!isText(block) && block?.kind !== 'check') return;
    const others = (parts: Block[], focus?: { key: string; at: number }) => this.put([...this.state.blocks.slice(0, index), ...parts, ...this.state.blocks.slice(index + 1)], focus);
    if (isText(block)) {
      if (!needsSplit(text)) return others([{ ...block, text }]);
      const parts = readTyped(text).map(withKey) as Block[];
      return others(parts, this.place(parts, writeMemo(readTyped(text.slice(0, caret)))));
    }
    if (!text.includes('\n')) return others([{ ...block, text }]);
    // Enter on an empty row ends the list.
    if (text === '\n') { const line = withKey({ kind: 'text', text: '' } as TextPart); return others([line], { key: line.key, at: 0 }); }
    // A list pasted behind the words of a row begins below them.
    const pasted = /^(.*\S)((?:[-*] )?\[[ xX]\] )/.exec(text)?.[1].length;
    if (pasted) { text = `${text.slice(0, pasted)}\n${text.slice(pasted)}`; if (caret > pasted) caret++; }
    const [first, ...more] = text.split('\n');
    // A pasted list brings its own marks.
    const words = first.replace(/^\s*(?:[-*] )?\[[ xX]?\] /, '');
    const rows = more.map(line => { const [part] = readTyped(line); return withKey(part.kind === 'text' ? { ...newCheck(part.text), before: block.before } : part); }) as Block[];
    const line = text.slice(0, caret).split('\n').length - 1;
    const at = caret - (text.lastIndexOf('\n', caret - 1) + 1);
    others([{ ...block, text: words }, ...rows], line ? { key: rows[line - 1].key, at } : { key, at: caret });
  }

  /** The block and the place in it that `before`, the Markdown left of the caret, ends in. */
  private place(blocks: Block[], before: string): { key: string; at: number } {
    const parts = readMemo(before), last = parts[parts.length - 1];
    const block = blocks[Math.min(parts.length, blocks.length) - 1];
    return { key: block.key, at: last.kind === 'file' ? 0 : last.text.length };
  }

  /** Backspace at the start of a check row: it joins the row above, or becomes plain text. */
  backspace(key: string): void {
    const index = this.indexOf(key), row = this.state.blocks[index], above = this.state.blocks[index - 1];
    if (row?.kind !== 'check') return;
    const rest = this.state.blocks.filter(block => block !== row);
    if (above?.kind === 'check') {
      rest[index - 1] = { ...above, text: above.text + row.text };
      return this.put(rest, { key: above.key, at: above.text.length });
    }
    const line = withKey({ kind: 'text', text: row.text } as TextPart);
    this.put(this.state.blocks.map(block => block === row ? line : block), { key: line.key, at: 0 });
  }

  toggle(key: string): void {
    this.edit({ blocks: this.state.blocks.map(block => block.key === key && block.kind === 'check' ? { ...block, mark: isDone(block) ? ' ' : 'x' } : block) });
  }

  /**
   * The check button: the lines with the selection become check rows, or a check row becomes text again. Without a selection a new
   * row is added at the end.
   */
  makeChecks(key: string | null, from = 0, to = from): void {
    const index = key ? this.indexOf(key) : -1, block = this.state.blocks[index];
    const around = (parts: Block[]) => [...this.state.blocks.slice(0, index), ...parts, ...this.state.blocks.slice(index + 1)];
    if (block?.kind === 'check') {
      const line = withKey({ kind: 'text', text: block.text } as TextPart);
      return this.put(around([line]), { key: line.key, at: from });
    }
    if (isText(block) && block.text.trim()) {
      const start = block.text.lastIndexOf('\n', from - 1) + 1;
      const stop = block.text.indexOf('\n', to) < 0 ? block.text.length : block.text.indexOf('\n', to);
      const rows = block.text.slice(start, stop).split('\n').map(line => withKey(newCheck(line.trim())));
      const line = block.text.slice(0, to).split('\n').length - block.text.slice(0, start).split('\n').length;
      const texts = [block.text.slice(0, Math.max(0, start - 1)), block.text.slice(stop + 1)].map(text => withKey({ kind: 'text', text } as TextPart));
      const parts = [...(start ? [{ ...texts[0], key: block.key }] : []), ...rows, ...(stop < block.text.length ? [texts[1]] : [])];
      return this.put(around(parts), { key: rows[line].key, at: rows[line].text.length });
    }
    const row = withKey(newCheck());
    const blocks = isText(block) ? around([row]) : [...this.state.blocks.filter((last, at, all) => at < all.length - 1 || !isText(last) || last.text.trim()), row];
    this.put(blocks, { key: row.key, at: 0 });
  }

  private focus(key: string, at: number): void { this.set({ focus: { key, at, seq: (this.state.focus?.seq ?? 0) + 1 } }); }

  /** Below the last block, or between two of them, there is always room for text. */
  writeAfter(key: string | null): void {
    const index = key ? this.indexOf(key) : this.state.blocks.length - 1;
    const block = this.state.blocks[index], next = this.state.blocks[index + 1];
    if (isText(block)) return this.focus(block.key, block.text.length);
    if (isText(next)) return this.focus(next.key, 0);
    const line = withKey({ kind: 'text', text: '' } as TextPart);
    this.put([...this.state.blocks.slice(0, index + 1), line, ...this.state.blocks.slice(index + 1)], { key: line.key, at: 0 });
  }

  /** The caret goes to the words above or below; without a block, to the first ones. */
  step(key: string | null, by: 1 | -1): boolean {
    for (let index = key ? this.indexOf(key) + by : 0; this.state.blocks[index]; index += by) {
      const block = this.state.blocks[index];
      if (block.kind !== 'text' && block.kind !== 'check') continue;
      this.focus(block.key, by < 0 ? block.text.length : 0);
      return true;
    }
    return false;
  }

  /** The same blocks in another order. */
  arrange(blocks: Block[]): void { this.put(blocks); }

  /** Takes blocks out and gives back what puts them in again. */
  remove(gone: (block: Block) => boolean): () => void {
    const before = this.state.blocks;
    for (const block of before) if (block.kind === 'upload' && gone(block)) { this.uploads.get(block.key)?.abort(); this.uploads.delete(block.key); }
    this.put(before.filter(block => !gone(block)));
    const left = this.words;
    return () => {
      if (same(this.words, left)) return this.edit({ blocks: before });
      // Something was written since: each one goes below the block it was below.
      const blocks = [...this.state.blocks];
      before.forEach((block, index) => {
        if (gone(block)) blocks.splice(index ? blocks.findIndex(row => row.key === before[index - 1].key) + 1 : 0, 0, block);
      });
      this.put(blocks);
    };
  }

  uncheckAll(): void {
    this.edit({ blocks: this.state.blocks.map(block => block.kind === 'check' ? { ...block, mark: ' ' } : block) });
  }

  // ─── Files ─────────────────────────────────────────────────────────────────

  /** Files are put below the given block, else at the end. */
  addFiles(files: readonly File[], after: string | null = null): void {
    const added = files.map(file => withKey({ kind: 'upload', file, sent: 0, error: '' } as UploadPart));
    if (!added.length) return;
    const blocks = this.state.blocks, last = blocks[blocks.length - 1];
    let at = after ? this.indexOf(after) + 1 : blocks.length;
    // An empty last line stays the last line.
    if (at === blocks.length && isText(last) && !last.text.trim()) at--;
    this.edit({ blocks: [...blocks.slice(0, at), ...added, ...blocks.slice(at)] });
    for (const { key } of added) void this.upload(key);
  }

  upload(key: string): Promise<void> {
    const done = this.bring(key);
    this.arriving = Promise.all([this.arriving, done]);
    return done;
  }

  private async bring(key: string): Promise<void> {
    const block = this.state.blocks[this.indexOf(key)];
    if (block?.kind !== 'upload' || this.uploads.has(key)) return;
    const show = (patch: Partial<UploadPart>) => this.set({ blocks: this.state.blocks.map(row => row.key === key ? { ...row, ...patch } as Block : row) });
    const refused = !block.file.size ? 'memo_file_empty' : block.file.size > MEMO_FILE_MAX_BYTES ? 'memo_file_too_large' : '';
    if (refused) return show({ error: refused });
    const stop = new AbortController();
    this.uploads.set(key, stop);
    show({ error: '', sent: 0 });
    try {
      const file = await uploadMemoFile(await this.created(), block.file, sent => { this.used(); show({ sent }); }, stop.signal);
      this.uploads.delete(key);
      if (stop.signal.aborted) return;
      this.set({ files: { ...this.state.files, [file.id]: file } });
      this.edit({ blocks: this.state.blocks.map(row => row.key === key ? { ...newFile(file.id, file.name), key } : row) });
      await this.flush();
    } catch (error) {
      this.uploads.delete(key);
      if (!stop.signal.aborted) show({ error: (error as ApiError).code || (error as Error).message });
    }
  }

  /** Files need a memo to belong to. */
  private async created(): Promise<string> {
    if (!this.state.id) await this.save(true);
    if (!this.state.id) throw new Error(this.state.error);
    return this.state.id;
  }

  /** The editor was closed: saves, waits for files on their way, and deletes a memo that was left empty. */
  async close(): Promise<void> {
    await this.flush();
    await this.arriving;
    const { id, phase, state } = this.state;
    if (id && phase === 'open' && state === 'active' && this.empty && !this.state.conflict) {
      await memoApi.remove(id).then(() => this.onSaved(id, null), () => { /* It stays as an empty memo. */ });
    }
  }
}

/** Memos that are open, or closed but not saved yet. They outlive the page, so a video still arrives after the person went on. */
const editings = new Set<MemoEditing>();
const shown = new WeakSet<MemoEditing>();
const warn = (event: BeforeUnloadEvent) => { if ([...editings].some(editing => editing.busy)) event.preventDefault(); };
const saveHidden = () => { if (document.visibilityState === 'hidden') for (const editing of editings) void editing.flush(); };

export function openEditing(id: string, fresh: Partial<MemoProps & Words>, onSaved: MemoEditing['onSaved']): MemoEditing {
  if (!editings.size) { window.addEventListener('beforeunload', warn); document.addEventListener('visibilitychange', saveHidden); }
  const kept = [...editings].find(open => id && open.state.id === id);
  // It may have been changed elsewhere since it was closed here.
  void kept?.refresh(Infinity);
  const editing = kept ?? new MemoEditing(id, fresh, onSaved);
  editing.onSaved = onSaved;
  editings.add(editing);
  shown.add(editing);
  return editing;
}

/** Resolves when everything is saved. A memo with something that is not stays here, and opening it again shows it. */
export async function closeEditing(editing: MemoEditing): Promise<void> {
  shown.delete(editing);
  await editing.close();
  if (shown.has(editing) || editing.busy || editing.missing.length) return;
  editings.delete(editing);
  if (!editings.size) { window.removeEventListener('beforeunload', warn); document.removeEventListener('visibilitychange', saveHidden); }
}
