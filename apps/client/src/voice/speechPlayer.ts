import { t as translate } from '../i18n/core';
import { api } from '../api';
import { playPcmStream } from './pcmPlayback';

export interface TextSpeechStream {
  update(text: string): void;
  endSegment(): void;
  finish(): Promise<void>;
  cancel(): void;
}

/**
 * 낭독기. 탭 안에서 **한 번에 한 목소리**만 낸다 — 새 낭독이 오면 이전 것을 끊는다(최신 답이 우선).
 * 음성 알림(`enqueueClip`)은 끊지 않고 **줄을 선다** — 대화 답을 듣는 중에 알림이 끼어들지 않고,
 * 답이 끝나면 차례로 나온다. 사용자가 말하기 시작하면(`stop`) 줄까지 비운다 — 조용히 하라는 뜻이다.
 *
 * 텍스트는 서버가 읽을 조각으로 나누고(`/voice/speakable` — 마크다운·코드·식별자 정리는 서버의
 * toSpeakable 한 곳에서), 조각마다 합성해(`/voice/speech`) 차례로 튼다. 한 조각을 트는 동안 다음
 * 조각을 미리 받아 두므로 첫 소리는 첫 조각의 합성 시간만큼만 늦다.
 *
 * 재생은 `<audio>` 하나를 계속 쓴다. iOS Safari 는 사용자 제스처 안에서 한 번 재생된 요소만
 * 나중에(제스처 없이) 소리를 낼 수 있으므로, 마이크·읽기 버튼을 누를 때 `unlock()` 으로 그 요소를
 * 깨워 둔다. 같은 요소를 계속 쓰는 이유가 그것이다.
 */

/**
 * 긴 글을 조각마다 읽는 쪽(레포트 읽어주기)이 쥐는 목소리. 쥐고 있는 동안 낭독기는 "읽는 중" 이고 음성 알림은 줄을
 * 선다. 다른 낭독(operator 대화의 답, 말하기 시작한 사용자의 stop)이 끼어들면 잃는다 — `onLost` 가 불린다.
 */
export interface ReadingVoice {
  /** 조각 하나를 튼다 — 끝까지 들리면 'ended', 잃었거나 놓았으면 'cut'. */
  play(blob: Blob): Promise<'ended' | 'cut'>;
  /** 그 자리에서 멈춘다. 멈춘 동안은 목소리를 비워 둔다(줄 선 알림이 나올 수 있다 — 그러면 잃는다). */
  pause(): void;
  /** 멈춘 자리부터 잇는다. 그 사이 목소리를 잃었으면 false — 그 조각을 처음부터 다시 튼다. */
  resume(): Promise<boolean>;
  /** 지금 조각만 끊는다 — 목소리는 쥔 채(다른 문단으로 건너뛸 때). */
  stopClip(): void;
  /** 목소리를 돌려준다(줄 선 알림이 나온다). */
  release(): void;
  readonly lost: boolean;
}

export interface SpeechState {
  speaking: boolean;
  /** 지금(또는 마지막으로) 읽은 것의 키 — 어느 답을 읽는지 화면이 알 수 있게. */
  key: string | null;
  error: string | null;
}

type Listener = (state: SpeechState) => void;

// 아주 짧은 무음 WAV — unlock 때 재생해 요소를 깨운다.
const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';

class SpeechPlayer {
  #audio: HTMLAudioElement | null = null;
  #context: AudioContext | null = null;
  #abort: AbortController | null = null;
  #textStreamActive = false;
  #generation = 0;
  #objectUrl: string | null = null;
  #endCurrent: (() => void) | null = null;
  #state: SpeechState = { speaking: false, key: null, error: null };
  #listeners = new Set<Listener>();
  #queue: Array<{ key: string; fetch: () => Promise<Blob>; onEnded?: () => void }> = [];
  #reading: { onLost: () => void } | null = null;

  get state(): SpeechState {
    return this.#state;
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #set(next: SpeechState): void {
    this.#state = next;
    for (const l of this.#listeners) l(next);
  }

  #element(): HTMLAudioElement {
    if (!this.#audio) {
      this.#audio = new Audio();
      this.#audio.preload = 'auto';
    }
    return this.#audio;
  }

  /** 사용자 제스처 안에서 부른다 — 이후 제스처 없는 재생(턴이 끝났을 때)이 막히지 않게. */
  unlock(): void {
    if (typeof AudioContext !== 'undefined') {
      this.#context ??= new AudioContext();
      void this.#context.resume().catch(() => undefined);
    }
    const el = this.#element();
    if (this.#state.speaking) return;
    el.src = SILENT_WAV;
    el.play().then(() => el.pause()).catch(() => undefined);
  }

  /** 읽기를 멈추고 기다리던 알림도 버린다. 사용자가 말하기 시작하면(barge-in) 곧바로 부른다. */
  stop(): void {
    this.#queue = [];
    this.#interrupt();
  }

  /** 지금 나오는 소리만 끊는다(줄 선 알림은 남는다). 긴 글을 읽던 쪽은 목소리를 잃는다. */
  #interrupt(): void {
    const reading = this.#reading;
    this.#reading = null;
    this.#generation += 1;
    this.#abort?.abort();
    this.#abort = null;
    this.#textStreamActive = false;
    const el = this.#audio;
    if (el) {
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
    this.#releaseUrl();
    this.#endCurrent?.();
    this.#endCurrent = null;
    if (this.#state.speaking) this.#set({ speaking: false, key: this.#state.key, error: null });
    reading?.onLost();
  }

  /**
   * 긴 글을 조각마다 읽는다(레포트 읽어주기). 앞의 낭독은 끊는다. 화면이 조각을 고르고(이전 · 다음 문단) 받아 온 소리를
   * `play` 로 넘긴다 — 멈춤 · 이어 듣기는 같은 `<audio>` 에서 한다(iOS 가 제스처로 깨운 그 요소).
   */
  beginReading(key: string, onLost: () => void): ReadingVoice {
    this.#interrupt();
    const generation = this.#generation;
    const reading = { onLost };
    this.#reading = reading;
    this.#set({ speaking: true, key, error: null });
    const alive = () => this.#reading === reading && this.#generation === generation;
    return {
      get lost() { return !alive(); },
      play: async (blob) => {
        if (!alive()) return 'cut';
        await this.#play(blob, generation);
        return alive() ? 'ended' : 'cut';
      },
      pause: () => {
        if (!alive()) return;
        this.#audio?.pause();
        this.#set({ speaking: false, key, error: null });
        void this.#drain();
      },
      resume: async () => {
        if (!alive()) return false;
        this.#set({ speaking: true, key, error: null });
        const el = this.#audio;
        if (!el?.src || el.ended) return true; // 조각 사이에서 멈췄다 — 다음 조각을 틀면 된다
        try { await el.play(); return alive(); } catch { return false; }
      },
      stopClip: () => {
        if (!alive()) return;
        const el = this.#audio;
        if (el) { el.pause(); el.removeAttribute('src'); el.load(); }
        this.#releaseUrl();
        this.#endCurrent?.();
        this.#endCurrent = null;
        this.#set({ speaking: true, key, error: null });
      },
      release: () => {
        if (this.#reading !== reading) return;
        this.#reading = null; // 스스로 놓는 것이다 — onLost 를 부르지 않는다
        if (this.#generation === generation) this.#interrupt();
        void this.#drain();
      },
    };
  }

  #releaseUrl(): void {
    if (this.#objectUrl) URL.revokeObjectURL(this.#objectUrl);
    this.#objectUrl = null;
  }

  #play(blob: Blob, generation: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (generation !== this.#generation) { resolve(); return; }
      const el = this.#element();
      this.#releaseUrl();
      this.#objectUrl = URL.createObjectURL(blob);
      const done = () => {
        el.onended = null;
        el.onerror = null;
        this.#endCurrent = null;
        resolve();
      };
      this.#endCurrent = done;
      el.onended = done;
      el.onerror = () => {
        el.onended = null;
        el.onerror = null;
        this.#endCurrent = null;
        reject(new Error(translate('audio playback failed')));
      };
      el.src = this.#objectUrl;
      el.play().catch((err) => {
        el.onended = null;
        el.onerror = null;
        this.#endCurrent = null;
        reject(err);
      });
    });
  }

  /**
   * `text`(화면용 답 그대로)를 읽는다. 앞의 낭독은 끊는다. 읽을 것이 없으면 조용히 끝난다.
   * 실패는 상태(error)로 남기고 던지지 않는다 — 낭독 실패가 대화를 막으면 안 된다.
   */
  async speak(text: string, key: string, options: { summary?: boolean } = {}): Promise<void> {
    this.#interrupt();
    const generation = this.#generation;
    this.#set({ speaking: true, key, error: null });
    const stale = () => generation !== this.#generation;
    try {
      const { chunks } = await api.voiceSpeakable(text, options.summary === true);
      if (stale()) return;
      const fetchChunk = (i: number): Promise<Blob> | null => {
        if (i >= chunks.length) return null;
        const p = api.synthesizeVoice(chunks[i]);
        p.catch(() => undefined); // 미리 받은 조각의 실패는 그 차례에 await 할 때 다룬다
        return p;
      };
      let next = fetchChunk(0);
      for (let i = 0; next; i++) {
        const blob = await next;
        if (stale()) return;
        next = fetchChunk(i + 1);
        await this.#play(blob, generation);
        if (stale()) return;
      }
      this.#releaseUrl();
      this.#set({ speaking: false, key, error: null });
    } catch (err: any) {
      if (stale()) return;
      this.#releaseUrl();
      this.#set({ speaking: false, key, error: playbackError(err) });
    }
    void this.#drain();
  }

  /** Consume growing text segments while the agent is still producing its turn.
   * Snapshots coalesce during playback; already spoken text is never replayed. */
  beginStream(key: string, options: { summary?: boolean; pcm?: boolean } = {}): TextSpeechStream {
    this.#interrupt();
    const generation = this.#generation;
    const abort = new AbortController();
    this.#abort = abort;
    this.#textStreamActive = true;
    this.#set({ speaking: false, key, error: null });
    const segments = [{ text: '', spoken: '', final: false, revision: 0, processed: -1 }];
    let closed = false;
    let wake: (() => void) | null = null;
    const notify = () => { wake?.(); wake = null; };
    abort.signal.addEventListener('abort', notify, { once: true });
    const done = (async () => {
      try {
        for (;;) {
          abort.signal.throwIfAborted();
          const segment = segments[0];
          if (!segment) {
            if (closed) break;
            await new Promise<void>((resolve) => { wake = resolve; });
            continue;
          }
          if (segment.processed === segment.revision) {
            await new Promise<void>((resolve) => { wake = resolve; });
            continue;
          }
          const revision = segment.revision;
          const final = segment.final;
          const { chunks } = await api.voiceSpeakable(segment.text, !!options.summary, !final, abort.signal);
          abort.signal.throwIfAborted();
          const ready = chunks.join(' ');
          // A late rewrite must never replay or misalign text already heard.
          if (ready.startsWith(segment.spoken)) {
            let offset = 0;
            // Preserve the server's request-sized chunks even when many sentences
            // accumulate while the previous audio is playing.
            const remaining = chunks.map((chunk) => {
              const rest = chunk.slice(Math.max(0, segment.spoken.length - offset)).trim();
              offset += chunk.length + 1;
              return rest;
            }).filter(Boolean);
            for (const rest of remaining) {
              this.#set({ speaking: true, key, error: null });
              if (options.pcm) {
                this.#context ??= new AudioContext();
                const response = await api.streamVoice(rest, abort.signal);
                await playPcmStream(response, this.#context, abort.signal);
              } else {
                const blob = await api.synthesizeVoice(rest, abort.signal);
                abort.signal.throwIfAborted();
                await this.#play(blob, generation);
              }
              abort.signal.throwIfAborted();
              this.#set({ speaking: false, key, error: null });
            }
            segment.spoken = ready;
          }
          segment.processed = revision;
          if (final) segments.shift();
        }
        if (generation === this.#generation) this.#set({ speaking: false, key, error: null });
      } catch (err) {
        if (generation === this.#generation && !abort.signal.aborted) {
          this.#set({ speaking: false, key, error: playbackError(err) });
        }
      } finally {
        abort.abort();
        if (generation === this.#generation) { this.#textStreamActive = false; this.#releaseUrl(); void this.#drain(); }
      }
    })();
    const endSegment = () => {
      if (closed || abort.signal.aborted) return;
      const segment = segments.at(-1);
      if (segment && !segment.final) { segment.final = true; segment.revision++; }
      notify();
    };
    return {
      update: (text) => {
        if (closed || abort.signal.aborted) return;
        let segment = segments.at(-1);
        if (!segment || segment.final) {
          segment = { text: '', spoken: '', final: false, revision: 0, processed: -1 };
          segments.push(segment);
        }
        if (segment.text !== text) {
          const added = text.slice(Math.max(0, segment.text.length - 1));
          segment.text = text;
          // Do not make a sanitizer request for every LLM token.
          if (/[.!?。！？…]\s|\n/.test(added)) { segment.revision++; notify(); }
        }
      },
      endSegment,
      finish: () => { endSegment(); closed = true; notify(); return done; },
      cancel: () => { if (generation === this.#generation) this.#interrupt(); },
    };
  }

  /** 미리 합성된 소리 하나(음성 알림)를 줄 세운다. 지금 아무것도 안 나오면 바로 튼다. */
  enqueueClip(fetchClip: () => Promise<Blob>, key: string, onEnded?: () => void): void {
    this.#queue.push({ key, fetch: fetchClip, onEnded });
    if (!this.#state.speaking && !this.#textStreamActive) void this.#drain();
  }

  async #drain(): Promise<void> {
    while (!this.#state.speaking && this.#queue.length) {
      const item = this.#queue.shift()!;
      this.#interrupt();
      const generation = this.#generation;
      this.#set({ speaking: true, key: item.key, error: null });
      try {
        const blob = await item.fetch();
        if (generation !== this.#generation) return;
        await this.#play(blob, generation);
        if (generation !== this.#generation) return;
        this.#releaseUrl();
        this.#set({ speaking: false, key: item.key, error: null });
        item.onEnded?.();
      } catch (err: any) {
        if (generation !== this.#generation) return;
        this.#releaseUrl();
        this.#set({ speaking: false, key: item.key, error: playbackError(err) });
      }
    }
  }
}

function playbackError(err: any): string {
  return err?.name === 'NotAllowedError'
    ? translate('브라우저가 자동 재생을 막았습니다 — 화면을 한 번 누른 뒤 다시 시도하세요.')
    : (err?.message || translate('읽기에 실패했습니다'));
}

export const speechPlayer = new SpeechPlayer();
