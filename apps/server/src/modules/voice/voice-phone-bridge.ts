import { randomUUID } from 'node:crypto';
import WebSocket, { type RawData } from 'ws';
import type { PhoneOutcome } from '../../entities/VoicePhoneCall';
import { readResult } from './voice-phone-providers';

/**
 * 통화 하나의 음성 중계 — KAT Cloud 의 통화 소켓과 OpenAI GPT-Live 의 주 WebSocket 을 잇는다. 양쪽이 같은
 * G.711 μ-law 8 kHz 를 쓰므로 변환하지 않고 base64 그대로 넘긴다. 음성과 대화 글은 저장하지 않는다.
 *
 * 우리가 통화 소켓을 닫으면 전화가 끊긴다. 상대가 먼저 끊으면 결과가 기록되지 않은 통화만 모델에게 결과를 물은 뒤
 * GPT-Live 세션을 정상 종료한다.
 */
const LIVE_URL = 'wss://api.openai.com/v1/live/sessions';
const AUDIO = { type: 'audio/pcmu', rate: 8000 };
const FAREWELL = 'awb-farewell';
/** GPT-Live 세션이 준비되기 전에 상대가 한 말을 최근 2초(20 ms × 100)까지 들고 있는다. */
const HELD_FRAMES = 100;
/** 받는 쪽이 멈춰 소켓에 쌓인 양이 이보다 크면 연결이 죽은 것이다. */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

const TIMING = {
  /** GPT-Live 세션이 시작돼야 하는 시간. */
  start: 12_000,
  /** KAT 이 통화 음성을 잇기까지 기다리는 상한 — 프로젝트에 통화 시작 안내 멘트가 있으면 그것이 끝난 뒤에 시작한다. */
  line: 40_000,
  /** KAT 은 20 ms 마다 음성을 보낸다. 이만큼 아무것도 없으면 끊긴 것이다. */
  silence: 15_000,
  /** 끝인사 뒤 이만큼 새 음성이 없으면 인사를 마친 것으로 본다. */
  quiet: 700,
  /** 끝인사를 기다리는 상한 — 모델이 계속 음성을 보내도 여기서 멈춘다. */
  farewell: 4_000,
  /** 보낸 음성이 상대에게 다 재생되기를 기다리는 상한. */
  playback: 10_000,
  /** 상대가 끊은 뒤 결과 기록을 기다리는 상한. */
  outcome: 15_000,
  /** `session.closed` 를 기다리는 상한. */
  close: 15_000,
};

export interface PhoneBridgeEvents {
  /** 통화 음성이 이어졌다. */
  connected(): Promise<void>;
  result(outcome: PhoneOutcome, summary: string, receipt: string): Promise<void>;
  /** 전화가 끊겼다. 결과 기록이 아직 뒤따를 수 있다. */
  hungUp(): Promise<void>;
  /** 양쪽 연결을 모두 정리했다. `spoke` 는 GPT-Live 세션이 시작됐는가. */
  done(end: { error: string; spoke: boolean }): Promise<void>;
  /** 공급자가 보낸 오류 코드(내용은 넘기지 않는다). */
  problem?(code: string): void;
}

export interface PhoneBridge {
  /** 전화를 끊는다. */
  hangUp(): void;
  /** 서버가 멈출 때 — 양쪽을 바로 끊는다. 통화 기록을 남기면 끝난다. */
  destroy(): Promise<void>;
}

export type LiveConnect = (url: string, apiKey: string) => WebSocket;
const connectLive: LiveConnect = (url, apiKey) =>
  new WebSocket(url, {
    headers: { Authorization: 'Bearer ' + apiKey },
    maxPayload: 4 * 1024 * 1024,
    perMessageDeflate: false,
    followRedirects: false,
    handshakeTimeout: TIMING.start,
  });

/** 세션을 열지 못한 까닭 — 화면이 사용자에게 할 일을 알려 줄 수 있는 만큼만 나눈다. */
function startFailure(error: { code?: unknown; type?: unknown } | null | undefined): string {
  if (error?.code === 'insufficient_quota' || error?.code === 'billing_hard_limit_reached') return 'openai_live_quota';
  if (error?.type === 'authentication_error' || error?.code === 'invalid_api_key') return 'openai_live_key_rejected';
  return 'openai_live_unavailable';
}

export function bridgePhoneStream(options: {
  line: WebSocket;
  session: { audio: object; [key: string]: unknown };
  apiKey: string;
  events: PhoneBridgeEvents;
  connect?: LiveConnect;
  timing?: Partial<typeof TIMING>;
}): PhoneBridge {
  const { line, events } = options;
  const timing = { ...TIMING, ...options.timing };
  const live = (options.connect ?? connectLive)(LIVE_URL, options.apiKey);

  let lineReady = false;
  let liveBegun = false;
  let liveReady = false;
  let recorded = false;
  let hungUp = false;
  let canceled = false;
  let finishing = false;
  let farewellSent = false;
  let liveClosing = false;
  let finished = false;
  let error = '';
  let lastLineMessage = Date.now();
  let lastSpeech = 0;
  let heard: string[] = [];
  let work = Promise.resolve();
  const answered = new Set<string>();
  const timers = new Set<NodeJS.Timeout>();

  const after = (ms: number, run: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      run();
    }, ms);
    timers.add(timer);
    return timer;
  };
  const send = (socket: WebSocket, message: object) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) return socket.terminate();
    socket.send(JSON.stringify(message));
  };
  const toLive = (message: object) => send(live, { event_id: randomUUID(), ...message });
  const hear = (audio: string) => send(live, { type: 'session.input_audio.append', audio });
  const say = (payload: string) => send(line, { event: 'media', media: { payload } });

  /** DB 기록은 온 순서대로 끝낸다. 실패해도 통화는 이어 가고, 남은 상태는 주기 점검이 바로잡는다. */
  const queue = (job: () => Promise<void>) => {
    work = work.then(job).catch(() => events.problem?.('phone_call_update_failed'));
    return work;
  };

  const closeLine = () => {
    if (line.readyState === WebSocket.OPEN) line.close(1000);
    else if (line.readyState === WebSocket.CONNECTING) line.terminate();
    // 상대 쪽이 닫기 응답을 주지 않아도 전화는 끊겨야 한다.
    after(2_000, () => line.terminate());
  };

  const finish = (now = false) => {
    if (finished) return;
    finished = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    clearInterval(watchdog);
    // 정상 종료 인사(close frame)를 보낸 소켓은 상대의 답을 기다린다. 답이 없으면 ws 가 30초 뒤 끊는다.
    if (now || line.readyState !== WebSocket.CLOSING) line.terminate();
    live.terminate();
    heard = [];
    void queue(() => events.done({ error, spoke: liveReady }));
  };

  const closeLive = () => {
    if (liveClosing || finished) return;
    liveClosing = true;
    if (!liveReady || live.readyState !== WebSocket.OPEN) return finish();
    toLive({ type: 'session.close' });
    after(timing.close, () => finish());
  };

  /** 전화가 끊긴 뒤 한 번. 결과가 없으면 모델에게 마지막으로 기록을 맡긴다. */
  const afterHangUp = () => {
    if (hungUp || finished) return;
    hungUp = true;
    void queue(() => events.hungUp());
    if (error || canceled || recorded || !liveReady || !lineReady || live.readyState !== WebSocket.OPEN) return closeLive();
    toLive({
      type: 'response.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: 'The phone call has ended. From the conversation so far, record the final outcome with record_outcome now. Use unconfirmed when the recipient did not clearly answer.',
          },
        ],
      },
    });
    toLive({ type: 'response.create' });
    after(timing.outcome, closeLive);
  };

  const fail = (code: string) => {
    if (finished || hungUp) return;
    error = code;
    closeLine();
    afterHangUp();
  };

  /** 끝인사가 상대에게 다 들린 다음 끊는다. */
  const sayGoodbye = () => {
    if (finishing || hungUp) return;
    finishing = true;
    // 인사와 동시에 끊기를 맡길 수 있으므로, 지금 조용하더라도 잠깐은 인사가 시작되기를 기다린다.
    lastSpeech = Date.now();
    const deadline = lastSpeech + timing.farewell;
    const settle = () => {
      if (hungUp || finished) return;
      const wait = Math.min(lastSpeech + timing.quiet, deadline) - Date.now();
      if (wait > 0) return void after(wait, settle);
      farewellSent = true;
      send(line, { event: 'mark', mark: { name: FAREWELL } });
      after(timing.playback, closeLine);
    };
    settle();
  };

  /** 상대에게 말이 닿을 때 세션을 시작한다. 미리 시작하면 첫 인사가 아무에게도 들리지 않는다. */
  const beginLive = () => {
    if (liveBegun || hungUp || !lineReady || live.readyState !== WebSocket.OPEN) return;
    liveBegun = true;
    toLive({
      type: 'session.start',
      session: { ...options.session, audio: { ...options.session.audio, format: AUDIO } },
    });
    after(timing.start, () => {
      if (!liveReady) fail('openai_live_unavailable');
    });
  };

  const answer = (callId: string, output: object) =>
    toLive({ type: 'response.item.create', item: { type: 'function_call_output', call_id: callId, output: JSON.stringify(output) } });

  const callFunction = async (item: any) => {
    if (typeof item?.call_id !== 'string' || answered.has(item.call_id)) return;
    if (item.name === 'finish_call') {
      answered.add(item.call_id);
      answer(item.call_id, { hanging_up: true });
      return sayGoodbye();
    }
    if (item.name !== 'record_outcome') return;
    answered.add(item.call_id);
    let args: unknown = null;
    try {
      args = JSON.parse(item.arguments);
    } catch {
      /* 형식이 틀린 결과는 기록하지 않고 그렇게 알린다. */
    }
    const result = readResult(args);
    if (result) {
      await events.result(result.outcome, result.summary, item.call_id);
      recorded = true;
    }
    answer(item.call_id, { recorded: !!result });
    if (hungUp && recorded) return closeLive();
    toLive({ type: 'response.create' });
  };

  const read = (data: RawData, binary: boolean): any => {
    if (binary) return null;
    try {
      return JSON.parse(data.toString());
    } catch {
      return null;
    }
  };

  line.on('message', (data, binary) => {
    lastLineMessage = Date.now();
    const message = read(data, binary);
    switch (message?.event) {
      case 'start':
        if (lineReady) return;
        if (message.start?.mediaFormat?.encoding !== 'audio/x-mulaw') return fail('kat_stream_format_unsupported');
        lineReady = true;
        beginLive();
        void queue(() => events.connected());
        return;
      case 'media': {
        const audio = message.media?.payload;
        if (typeof audio !== 'string' || !audio || hungUp) return;
        if (liveReady) return hear(audio);
        heard.push(audio);
        if (heard.length > HELD_FRAMES) heard.shift();
        return;
      }
      case 'mark':
        if (farewellSent && message.mark?.name === FAREWELL) closeLine();
        return;
      case 'stop':
        return afterHangUp();
    }
  });
  line.on('error', () => line.terminate());
  line.on('close', afterHangUp);

  live.on('open', beginLive);
  live.on('message', (data, binary) => {
    const event = read(data, binary);
    switch (event?.type) {
      case 'session.started':
        liveReady = true;
        for (const audio of heard) hear(audio);
        heard = [];
        // 세션을 여는 동안 상대가 끊었다.
        if (hungUp) closeLive();
        return;
      case 'session.output_audio.delta':
        if (typeof event.delta !== 'string' || !event.delta || hungUp || farewellSent) return;
        lastSpeech = Date.now();
        return say(event.delta);
      case 'response.event':
        if (event.event?.type === 'response.output_item.done' && event.event.item?.type === 'function_call')
          void queue(() => callFunction(event.event.item));
        return;
      case 'session.closed':
        // 우리가 닫지 않았는데 세션이 끝났으면 더 말할 상대가 없다.
        if (!hungUp) fail('openai_live_disconnected');
        return finish();
      case 'error': {
        const code = typeof event.error?.code === 'string' ? event.error.code : 'openai_error';
        events.problem?.(code.slice(0, 80));
        // 시작한 뒤의 오류는 명령 하나가 거절된 것이라 통화를 끊지 않는다.
        if (!liveReady) fail(startFailure(event.error));
      }
    }
  });
  live.on('unexpected-response', (_request, response) => {
    response.destroy();
    fail(response.statusCode === 401 || response.statusCode === 403 ? 'openai_live_key_rejected'
      : response.statusCode === 429 ? 'openai_live_quota' : 'openai_live_unavailable');
    live.terminate();
  });
  live.on('error', () => live.terminate());
  live.on('close', () => {
    if (finished) return;
    if (!hungUp) fail(liveReady ? 'openai_live_disconnected' : 'openai_live_unavailable');
    finish();
  });

  const watchdog = setInterval(() => {
    if (lineReady && !hungUp && Date.now() - lastLineMessage > timing.silence) line.terminate();
  }, Math.min(5_000, timing.silence));
  after(timing.line, () => {
    if (!lineReady) fail('kat_stream_connect_failed');
  });

  return {
    hangUp: () => {
      canceled = true;
      closeLine();
      afterHangUp();
    },
    destroy: () => {
      canceled = true;
      error ||= 'phone_bridge_interrupted';
      hungUp = true;
      finish(true);
      return work;
    },
  };
}
