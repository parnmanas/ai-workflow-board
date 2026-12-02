export function pcmBase64(buffer: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)));
}

/** Provider packets are mono little-endian PCM. Keep playback on the Web Audio clock so
 * jitter between WebSocket messages does not introduce gaps or overlap. */
export class LiveAudioPlayer {
  private readonly playing = new Set<AudioBufferSourceNode>();
  private nextTime = 0;
  private item = '';
  private itemStart = 0;
  constructor(private readonly context: AudioContext) {}

  append(base64: string, rate: number, item = '') {
    const raw = atob(base64);
    if (!raw.length || raw.length % 2 || !Number.isFinite(rate) || rate < 8000 || rate > 96000) throw new Error('Invalid live voice audio.');
    const buffer = this.context.createBuffer(1, raw.length / 2, rate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) {
      const value = raw.charCodeAt(i * 2) | (raw.charCodeAt(i * 2 + 1) << 8);
      samples[i] = (value >= 32768 ? value - 65536 : value) / 32768;
    }
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.context.destination);
    this.playing.add(node);
    node.onended = () => { this.playing.delete(node); node.disconnect(); };
    const start = Math.max(this.nextTime, this.context.currentTime + 0.012);
    if (item !== this.item) { this.item = item; this.itemStart = start; }
    node.start(start);
    this.nextTime = start + buffer.duration;
  }

  interrupt() {
    const pending = this.nextTime > this.context.currentTime && this.item
      ? { item: this.item, ms: Math.max(0, Math.floor((this.context.currentTime - this.itemStart) * 1000)) } : null;
    for (const source of this.playing) source.stop();
    this.playing.clear();
    this.nextTime = 0;
    this.item = '';
    return pending;
  }
}
