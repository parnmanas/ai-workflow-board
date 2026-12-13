// Only a fresh request followed by immediate playback measures end-to-end start latency.
// A manual replay of a previously generated blob must never enter this sample.
export function inspectLabAudio(url: string, startedAt: number, play: boolean, signal: AbortSignal) {
  return new Promise<{ durationMs: number; firstPlayingMs?: number }>((resolve, reject) => {
    const audio = new Audio();
    let firstPlayingMs: number | undefined;
    const timer = window.setTimeout(() => finish(new Error('Playback timeout')), play ? 210_000 : 15_000);
    const abort = () => finish(signal.reason);
    function finish(error?: Error) {
      const durationMs = Math.round(audio.duration * 1000);
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      audio.oncanplay = audio.onplaying = audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      if (error) reject(error);
      else if (!Number.isFinite(durationMs) || durationMs <= 0 || (play && firstPlayingMs == null)) reject(new Error('Invalid audio'));
      else resolve({ durationMs, firstPlayingMs });
    }
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) return abort();
    audio.onerror = () => finish(new Error('Playback failed'));
    audio.onplaying = () => { firstPlayingMs ??= Math.round(performance.now() - startedAt); };
    audio.onended = () => finish();
    audio.oncanplay = () => { if (!play) finish(); };
    audio.preload = 'auto';
    audio.src = url;
    if (play) void audio.play().catch(finish);
  });
}
