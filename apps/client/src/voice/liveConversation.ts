import { api } from '../api';
import { LiveAudioPlayer, pcmBase64 } from './liveAudio';
import { createLiveProtocol, type LiveProvider, type LiveCallbacks } from './liveProtocol';

export type { LiveProvider } from './liveProtocol';
export interface LiveConversationOptions extends LiveCallbacks {
  provider: LiveProvider;
  voice?: string;
  signal: AbortSignal;
  onEnded?: (error?: Error) => void;
}

/** Resolve only after the provider accepts the session. Abort also releases a late
 * microphone grant when the user closes the dialog during the permission prompt. */
export function startLiveConversation(options: LiveConversationOptions): Promise<{ stop(): void }> {
  const { provider, signal } = options;
  return new Promise((resolve, reject) => {
    let closed = false;
    let ready = false;
    const resources: (() => void)[] = [];
    const network = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (error?: Error) => {
      if (closed) return;
      closed = true;
      network.abort();
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      for (const release of resources.reverse()) {
        try { release(); } catch { /* already released */ }
      }
      if (ready) options.onEnded?.(error);
      else reject(error ?? new DOMException('Voice session stopped', 'AbortError'));
    };
    const abort = () => cleanup();
    const connected = () => {
      if (closed || ready) return;
      clearTimeout(timer);
      ready = true;
      resolve({ stop: abort });
    };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    async function connect() {
      const context = new AudioContext();
      resources.push(() => { if (context.state !== 'closed') void context.close().catch(() => {}); });
      const resume = context.resume();
      // Register the microphone release as soon as permission is granted, even if
      // context activation or the other branch of initialization has failed.
      const microphone = navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      }).then(stream => {
        const stopTracks = () => stream.getTracks().forEach(track => track.stop());
        if (closed) stopTracks(); else resources.push(stopTracks);
        return stream;
      });
      const [, stream] = await Promise.all([resume, microphone]);
      network.signal.throwIfAborted();
      timer = setTimeout(() => cleanup(new Error('Live voice connection timed out.')), 30000);
      const player = new LiveAudioPlayer(context);
      resources.push(() => player.interrupt());
      const protocol = createLiveProtocol(provider, options, {
        connected, ended: cleanup, player, active: () => !closed,
      });

      if (provider === 'openai') {
        const peer = new RTCPeerConnection();
        let channel: RTCDataChannel | undefined;
        resources.push(() => {
          if (!channel || channel.readyState !== 'open') { peer.close(); return; }
          // Allow the provider to finalize metering. Microphone tracks and the
          // local audio graph are released immediately by the outer cleanup.
          const deadline = setTimeout(() => peer.close(), 2000);
          const closePeer = () => { clearTimeout(deadline); peer.close(); };
          channel.onclose = closePeer;
          channel.onmessage = ({ data }) => {
            try { if (JSON.parse(data).type === 'session.closed') closePeer(); } catch { /* closing */ }
          };
          try { channel.send(JSON.stringify({ type: 'session.close' })); } catch { closePeer(); }
        });
        peer.addTrack(stream.getAudioTracks()[0], stream);
        peer.ontrack = ({ track }) => {
          if (closed) return;
          const remote = new MediaStream([track]);
          // Chromium feeds a remote WebRTC track into Web Audio only while a media element
          // also consumes it; otherwise the source node stays silent. The muted sink keeps
          // playback on the AudioContext resumed in the user gesture.
          const sink = new Audio();
          sink.muted = true;
          sink.srcObject = remote;
          void sink.play().catch(() => undefined);
          const source = context.createMediaStreamSource(remote);
          source.connect(context.destination);
          resources.push(() => { source.disconnect(); sink.pause(); sink.srcObject = null; });
        };
        channel = peer.createDataChannel('oai-events');
        channel.onmessage = ({ data }) => protocol.receive(data, msg => {
          if (channel?.readyState === 'open') channel.send(JSON.stringify(msg));
        });
        channel.onclose = () => cleanup(new Error('Live voice connection closed.'));
        peer.onconnectionstatechange = () => {
          if (peer.connectionState === 'failed') cleanup(new Error('Could not establish the live audio connection.'));
        };
        await peer.setLocalDescription(await peer.createOffer());
        await waitForIce(peer, network.signal);
        const result = await api.createLiveVoiceSession(provider, peer.localDescription!.sdp, network.signal, options.voice);
        network.signal.throwIfAborted();
        if (!result.sdp) throw new Error('Missing live voice SDP answer.');
        await peer.setRemoteDescription({ type: 'answer', sdp: result.sdp });
        return;
      }

      await context.audioWorklet.addModule('/voice/pcm-capture.js');
      network.signal.throwIfAborted();
      const result = await api.createLiveVoiceSession(provider, undefined, network.signal, options.voice);
      network.signal.throwIfAborted();
      const expectedHost = provider === 'gemini' ? 'generativelanguage.googleapis.com' : 'api.elevenlabs.io';
      if (!result.url || new URL(result.url).origin !== 'wss://' + expectedHost) throw new Error('Invalid live voice socket endpoint.');
      if (provider === 'elevenlabs' && !result.token) throw new Error('Missing live voice session token.');
      const ws = provider === 'gemini' ? new WebSocket(result.url)
        : new WebSocket(result.url, ['realtime', 'openai-insecure-api-key.' + result.token]);
      resources.push(() => ws.close());
      ws.binaryType = 'arraybuffer';
      const send = (event: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event)); };
      ws.onopen = () => { if (provider === 'gemini') send({ setup: result.setup }); };
      ws.onmessage = ({ data }) => protocol.receive(data, send);
      ws.onerror = () => cleanup(new Error('Live voice connection failed.'));
      ws.onclose = event => cleanup(event.code === 1000 ? undefined : new Error('Live voice disconnected (' + event.code + ').'));
      const rate = provider === 'gemini' ? 16000 : 24000;
      const mic = context.createMediaStreamSource(stream);
      const capture = new AudioWorkletNode(context, 'awb-live-pcm', { numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { rate } });
      const silent = context.createGain();
      silent.gain.value = 0;
      mic.connect(capture).connect(silent).connect(context.destination);
      capture.port.onmessage = ({ data }) => {
        if (!ready || closed || ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > 512000) { cleanup(new Error('Live voice network is too slow.')); return; }
        const audio = pcmBase64(data);
        send(provider === 'gemini' ? { realtimeInput: { audio: { data: audio, mimeType: 'audio/pcm;rate=16000' } } }
          : { type: 'input_audio_buffer.append', audio });
      };
      resources.push(() => { capture.port.close(); capture.disconnect(); silent.disconnect(); mic.disconnect(); });
    }
    void connect().catch(err => cleanup(err instanceof Error ? err : new Error('Could not start live voice.')));
  });
}

function waitForIce(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = () => {
      peer.removeEventListener('icegatheringstatechange', change);
      signal.removeEventListener('abort', finish);
      if (signal.aborted) reject(signal.reason); else resolve();
    };
    const change = () => { if (peer.iceGatheringState === 'complete') finish(); };
    peer.addEventListener('icegatheringstatechange', change);
    signal.addEventListener('abort', finish, { once: true });
  });
}
