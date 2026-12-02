// Record mono PCM at the provider's sample rate, independent of microphone hardware.
class LivePcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.rate = options.processorOptions.rate;
    this.packet = new Int16Array(Math.round(this.rate / 25));
    this.cursor = 0;
    this.phase = 0;
    this.sum = 0;
    this.count = 0;
  }

  process(inputs) {
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (const sample of samples) {
      this.sum += sample;
      this.count++;
      this.phase += this.rate;
      if (this.phase < sampleRate) continue;
      const amplitude = Math.max(-1, Math.min(1, this.sum / this.count));
      while (this.phase >= sampleRate) {
        this.phase -= sampleRate;
        this.packet[this.cursor++] = amplitude * (amplitude < 0 ? 32768 : 32767);
        if (this.cursor === this.packet.length) {
          this.port.postMessage(this.packet.buffer, [this.packet.buffer]);
          this.packet = new Int16Array(Math.round(this.rate / 25));
          this.cursor = 0;
        }
      }
      this.sum = 0;
      this.count = 0;
    }
    return true;
  }
}

registerProcessor('awb-live-pcm', LivePcmCapture);
