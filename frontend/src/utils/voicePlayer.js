// ---------------------------------------------------------------------------
// One player for every voice in the game (called numbers, game start, game
// end). Each recording is downloaded and decoded ONCE into memory, so it can
// start at the same moment its number appears on screen.
//
// Rules that keep the voice and the screen together:
//   - playback starts at the first syllable, not at the recording's silence
//   - only one voice at a time: a new one stops the one before it
//   - a voice that can't start in time is skipped, never played late
// ---------------------------------------------------------------------------

// The recordings are mostly .m4a today; the others are tried when a file
// doesn't exist in that format.
const VOICE_FORMATS = ['m4a', 'wav', 'mp3', 'ogg'];

// A voice that hasn't started this long after it was asked for is skipped
const LATE_LIMIT_MS = 400;

// The recordings vary by about 10 dB in loudness, so each voice is turned up
// or down to this speech level (-16 dB RMS), never past the point where its
// loudest moment would distort.
const TARGET_SPEECH_RMS = Math.pow(10, -16 / 20);
const MAX_PEAK = 0.98;

let audioCtx = null;
const voices = new Map();  // path → { buffer, start, end, gain }
const loading = new Map(); // path → promise, while a recording is on its way
let playId = 0;            // goes up on every play/stop, so older requests give up
let stopCurrent = null;    // stops the voice playing now
let currentEndsAt = 0;     // performance.now() time its speech finishes

function getAudioContext() {
  if (audioCtx) return audioCtx;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  audioCtx = new Ctx();

  // Phones only allow sound after the player has touched the screen once, and
  // pause it while the app is in the background — wake it up on both.
  // (On touch screens it's the END of a tap that counts as permission.)
  const unlock = () => {
    if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
  };
  ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'].forEach(evt =>
    window.addEventListener(evt, unlock, { passive: true })
  );
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) unlock();
  });
  return audioCtx;
}

/**
 * Download and decode a recording into memory. Safe to call more than once.
 * @param {string} path - without the extension, e.g. "/sounds/numbers/B1"
 */
export function loadVoice(path) {
  const ctx = getAudioContext();
  if (!ctx || voices.has(path)) return Promise.resolve();
  if (loading.has(path)) return loading.get(path);

  const promise = fetchVoice(ctx, path, 0)
    .then(buffer => { voices.set(path, { buffer, ...measureSpeech(buffer) }); })
    .finally(() => loading.delete(path));
  loading.set(path, promise);
  return promise;
}

function fetchVoice(ctx, path, formatIndex) {
  if (formatIndex >= VOICE_FORMATS.length) return Promise.reject(new Error(`No recording found for ${path}`));
  return fetch(`${path}.${VOICE_FORMATS[formatIndex]}`)
    .then(res => (res.ok ? res.arrayBuffer() : Promise.reject(new Error(res.status))))
    .then(data => new Promise((ok, fail) => ctx.decodeAudioData(data, ok, fail)))
    .catch(() => fetchVoice(ctx, path, formatIndex + 1));
}

// Find where the speech starts and ends (seconds), and how much to turn the
// voice up or down. Recordings begin with up to a second or more of silence,
// and some have a click in it, so one loud sample isn't enough: speech is
// where the sound STAYS loud.
function measureSpeech(buffer) {
  const FRAME_SECONDS = 0.01;
  const frameSize = Math.max(1, Math.round(buffer.sampleRate * FRAME_SECONDS));
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  const levels = [];
  for (let from = 0; from < buffer.length; from += frameSize) {
    const to = Math.min(buffer.length, from + frameSize);
    let sum = 0;
    for (const data of channels) {
      for (let i = from; i < to; i++) sum += data[i] * data[i];
    }
    levels.push(Math.sqrt(sum / ((to - from) * channels.length)));
  }
  const loudest = levels.reduce((a, b) => Math.max(a, b), 0);
  if (loudest === 0) return { start: 0, end: buffer.duration, gain: 1 };

  // Speech begins at the first loud frame with at least 6 loud frames in its
  // first 80ms (a click is over in one or two)
  const loud = loudest * 0.08;
  let first = levels.findIndex((level, i) =>
    level >= loud && levels.slice(i, i + 8).filter(l => l >= loud).length >= 6);
  if (first < 0) first = 0;
  let last = levels.length - 1;
  while (last > first && levels[last] < loud) last--;

  // Step back over a soft beginning (at most 60ms), plus one frame so the
  // first syllable isn't clipped
  const soft = loudest * 0.025;
  for (let steps = 0; steps < 6 && first > 0 && levels[first - 1] >= soft; steps++) first--;
  first = Math.max(0, first - 1);

  let sum = 0, count = 0, peak = 0;
  const to = Math.min(buffer.length, (last + 1) * frameSize);
  for (const data of channels) {
    for (let i = first * frameSize; i < to; i++) {
      sum += data[i] * data[i];
      count++;
      peak = Math.max(peak, Math.abs(data[i]));
    }
  }
  return {
    start: (first * frameSize) / buffer.sampleRate,
    end: to / buffer.sampleRate,
    gain: Math.min(TARGET_SPEECH_RMS / Math.sqrt(sum / count), MAX_PEAK / peak),
  };
}

/** Stop the voice playing now, and any that is still waiting to start. */
export function stopVoice() {
  playId++;
  currentEndsAt = 0;
  if (stopCurrent) stopCurrent();
  stopCurrent = null;
}

/** How long (ms) until the voice playing now has finished speaking. */
export function voiceTimeLeftMs() {
  return Math.max(0, currentEndsAt - performance.now());
}

/**
 * Play a recording now, stopping the one before it.
 * @param {string} path - without the extension, e.g. "/sounds/numbers/B1"
 * @param {number} volume - 0 to 1
 * @returns {Promise<boolean>} false when it couldn't start in time and was skipped
 */
export async function playVoice(path, volume = 0.8) {
  stopVoice();
  const id = playId;
  const askedAt = performance.now();
  const inTime = () => id === playId && performance.now() - askedAt <= LATE_LIMIT_MS;

  const ctx = getAudioContext();
  if (!ctx) return playWithoutWebAudio(path, volume, inTime);

  // Ready and awake: starts right here, before anything is waited for
  if (ctx.state === 'running' && voices.has(path)) {
    startVoice(ctx, voices.get(path), volume);
    return true;
  }

  // Still downloading, or the phone paused the sound: play it only if that is
  // sorted out in time
  const awake = ctx.state === 'running' ? null : ctx.resume();
  try {
    await Promise.all([loadVoice(path), awake]);
  } catch (err) {
    console.warn('Voice not available:', err.message);
    return inTime() ? playWithoutWebAudio(path, volume, inTime) : false;
  }
  if (!inTime()) return false;
  startVoice(ctx, voices.get(path), volume);
  return true;
}

function startVoice(ctx, voice, volume) {
  const source = ctx.createBufferSource();
  const gain = ctx.createGain();
  gain.gain.value = volume * voice.gain;
  source.buffer = voice.buffer;
  source.connect(gain).connect(ctx.destination);
  source.start(0, voice.start);
  currentEndsAt = performance.now() + (voice.end - voice.start) * 1000;
  stopCurrent = () => {
    try { source.stop(); } catch { /* already ended */ }
  };
}

// Only for browsers that can't decode the recordings themselves
async function playWithoutWebAudio(path, volume, inTime) {
  for (const format of VOICE_FORMATS) {
    const audio = new Audio(`${path}.${format}`);
    audio.volume = volume;
    try {
      await audio.play();
    } catch {
      if (!inTime()) return false;
      continue;
    }
    if (!inTime()) {
      audio.pause();
      return false;
    }
    stopCurrent = () => audio.pause();
    return true;
  }
  return false;
}
