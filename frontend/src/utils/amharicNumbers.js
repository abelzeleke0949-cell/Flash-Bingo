// Convert numbers 1-75 to Amharic text for TTS
const AMHARIC_NUMBERS = {
  1: 'አንድ', 2: 'ሁለት', 3: 'ሦስት', 4: 'አራት', 5: 'አምስት',
  6: 'ስድስት', 7: 'ሰባት', 8: 'ስምንት', 9: 'ዘጠኝ', 10: 'አስር',
  11: 'አስራ አንድ', 12: 'አስራ ሁለት', 13: 'አስራ ሦስト', 14: 'አስራ አራት', 15: 'አስራ አምስት',
  16: 'አስራ ስድስት', 17: 'አስራ ሰባት', 18: 'አስራ ስምንት', 19: 'አስራ ዘጠኝ', 20: 'ሃያ',
  21: 'ሃያ አንድ', 22: 'ሃያ ሁለት', 23: 'ሃያ ሦስት', 24: 'ሃያ አራት', 25: 'ሃያ አምስት',
  26: 'ሃያ ስድስት', 27: 'ሃያ ሰባት', 28: 'ሃያ ስምንት', 29: 'ሃያ ዘጠኝ', 30: 'ሰላሳ',
  31: 'ሰላሳ አንድ', 32: 'ሰላሳ ሁለት', 33: 'ሰላሳ ሦስት', 34: 'ሰላሳ አራት', 35: 'ሰላሳ አምስት',
  36: 'ሰላሳ ስድስት', 37: 'ሰላሳ ሰባት', 38: 'ሰላሳ ስምንት', 39: 'ሰላሳ ዘጠኝ', 40: 'አርባ',
  41: 'አርባ አንድ', 42: 'አርባ ሁለት', 43: 'አርባ ሦስት', 44: 'አርባ አራት', 45: 'አርባ አምስት',
  46: 'አርባ ስድስት', 47: 'አርባ ሰባት', 48: 'አርባ ስምንት', 49: 'አርባ ዘጠኝ', 50: 'አምሳ',
  51: 'አምሳ አንድ', 52: 'አምሳ ሁለት', 53: 'አምሳ ሦስት', 54: 'አምሳ አራት', 55: 'አምሳ አምስት',
  56: 'አምሳ ስድስት', 57: 'አምሳ ሰባት', 58: 'አምሳ ስምንት', 59: 'አምሳ ዘጠኝ', 60: 'ስልሳ',
  61: 'ስልሳ አንድ', 62: 'ስልሳ ሁለት', 63: 'ስልሳ ሦስት', 64: 'ስልሳ አራት', 65: 'ስልሳ አምስት',
  66: 'ስልሳ ስድስት', 67: 'ስልሳ ሰባት', 68: 'ስልሳ ስምንት', 69: 'ስልሳ ዘጠኝ', 70: 'ሰባ',
  71: 'ሰባ አንድ', 72: 'ሰባ ሁለት', 73: 'ሰባ ሦስት', 74: 'ሰባ አራት', 75: 'ሰባ አምስት'
};

const LETTER_NAMES = {
  'B': 'ቢ',
  'I': 'አይ',
  'N': 'ኤን',
  'G': 'ጂ',
  'O': 'ኦ'
};

/**
 * Convert a bingo number (e.g., "B15", "N42") to Amharic text for TTS
 * @param {string} bingoNumber - Format: "B15", "N42", etc.
 * @returns {string} Amharic text, e.g., "ቢ አስራ አምስት" (B fifteen)
 */
export function numberToAmharic(bingoNumber) {
  if (!bingoNumber || bingoNumber === 'FREE') return '';
  
  // Extract letter and number (e.g., "B15" → "B" and "15")
  const letter = bingoNumber.charAt(0).toUpperCase();
  const num = parseInt(bingoNumber.slice(1), 10);
  
  if (!LETTER_NAMES[letter] || !AMHARIC_NUMBERS[num]) {
    console.warn(`Unknown bingo number format: ${bingoNumber}`);
    return '';
  }
  
  return `${LETTER_NAMES[letter]} ${AMHARIC_NUMBERS[num]}`;
}

// ---------------------------------------------------------------------------
// Instant playback: every number's voice is downloaded and decoded ONCE into
// memory, so when a number is called the voice starts at the same moment the
// number pops on screen (instead of waiting for a fresh download each call).
// ---------------------------------------------------------------------------
const ALL_NUMBERS = [
  ...Array.from({ length: 15 }, (_, i) => `B${i + 1}`),
  ...Array.from({ length: 15 }, (_, i) => `I${i + 16}`),
  ...Array.from({ length: 15 }, (_, i) => `N${i + 31}`),
  ...Array.from({ length: 15 }, (_, i) => `G${i + 46}`),
  ...Array.from({ length: 15 }, (_, i) => `O${i + 61}`),
];

// The recordings are .m4a today; the others stay as fallbacks in case files
// are swapped for a different format later.
const VOICE_FORMATS = ['m4a', 'wav', 'mp3', 'ogg'];

let audioCtx = null;
const decodedVoices = new Map(); // bingoNumber → { buffer, offset, gain }
let preloadStarted = false;
let currentVoice = null; // the voice playing now, stopped if the next number comes first

// The recordings vary by about 10 dB in loudness, so each voice is turned up
// or down to this speech level (-16 dB RMS), never past the point where its
// loudest moment would distort.
const TARGET_SPEECH_RMS = Math.pow(10, -16 / 20);
const MAX_PEAK = 0.98;

function getAudioContext() {
  if (audioCtx) return audioCtx;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  audioCtx = new Ctx();

  // Phones only allow sound after the player has touched the screen once —
  // wake the audio engine up on the first tap/click anywhere.
  const unlock = () => {
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  };
  ['pointerdown', 'touchstart', 'keydown'].forEach(evt =>
    window.addEventListener(evt, unlock, { passive: true })
  );
  return audioCtx;
}

/**
 * Download and decode all 75 number voices into memory, in the background.
 * Safe to call more than once — only the first call does any work.
 */
export function preloadNumberSounds() {
  if (preloadStarted) return;
  preloadStarted = true;
  const ctx = getAudioContext();
  if (!ctx) return;

  ALL_NUMBERS.forEach(num => {
    loadVoice(ctx, num, 0)
      .then(decoded => {
        const offset = speechStart(decoded);
        decodedVoices.set(num, { buffer: decoded, offset, gain: levelGain(decoded, offset) });
      })
      .catch(() => { /* falls back to the normal player for this number */ });
  });
}

function loadVoice(ctx, num, formatIndex) {
  if (formatIndex >= VOICE_FORMATS.length) return Promise.reject(new Error('not found'));
  return fetch(`/sounds/numbers/${num}.${VOICE_FORMATS[formatIndex]}`)
    .then(res => (res.ok ? res.arrayBuffer() : Promise.reject(new Error(res.status))))
    .then(buf => new Promise((ok, fail) => ctx.decodeAudioData(buf, ok, fail)))
    .catch(() => loadVoice(ctx, num, formatIndex + 1));
}

// Recordings often begin with a short stretch of silence, which makes the
// voice trail behind the number on screen. Find where the speech actually
// starts so playback can skip straight to it.
function speechStart(buffer) {
  const threshold = 0.02;
  const lead = Math.floor(buffer.sampleRate * 0.01); // keep 10ms so the first syllable isn't clipped
  let first = buffer.length;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < first; i++) {
      if (Math.abs(data[i]) > threshold) { first = i; break; }
    }
  }
  if (first >= buffer.length) return 0;
  return Math.max(0, first - lead) / buffer.sampleRate;
}

// How much to turn this voice up or down so its speech plays at
// TARGET_SPEECH_RMS, measured over the spoken part only (silence would make
// a short word look quiet), without pushing its peak past MAX_PEAK.
function levelGain(buffer, offset) {
  const threshold = 0.02;
  let sum = 0, count = 0, peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    let last = data.length - 1;
    while (last > 0 && Math.abs(data[last]) <= threshold) last--;
    for (let i = Math.floor(offset * buffer.sampleRate); i <= last; i++) {
      sum += data[i] * data[i];
      count++;
      peak = Math.max(peak, Math.abs(data[i]));
    }
  }
  if (count === 0 || sum === 0 || peak === 0) return 1;
  const rms = Math.sqrt(sum / count);
  return Math.min(TARGET_SPEECH_RMS / rms, MAX_PEAK / peak);
}

function playDecoded(bingoNumber, volume) {
  const ctx = audioCtx;
  const voice = decodedVoices.get(bingoNumber);
  if (!ctx || !voice) return null;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  if (ctx.state === 'closed') return null;

  // Never talk over the previous number (e.g. calls bunching up after a
  // reconnect) — the new number wins
  if (currentVoice) {
    try { currentVoice.stop(); } catch (e) { /* already ended */ }
  }

  return new Promise(resolve => {
    const source = ctx.createBufferSource();
    const gain = ctx.createGain();
    gain.gain.value = volume * voice.gain;
    source.buffer = voice.buffer;
    source.connect(gain).connect(ctx.destination);
    source.onended = () => {
      if (currentVoice === source) currentVoice = null;
      resolve();
    };
    currentVoice = source;
    source.start(0, voice.offset);
  });
}

/**
 * Speak a bingo number using pre-recorded audio files
 * Audio files should be placed in /public/sounds/numbers/
 * Supports formats: .mp3, .m4a, .ogg, .wav
 * Expected filenames: B1.mp3 (or B1.m4a), B2.mp3, ..., O75.mp3
 *
 * @param {string} bingoNumber - Format: "B15", "N42", etc.
 * @param {number} volume - Volume level (0-1, default 0.8)
 * @returns {Promise<void>}
 */
export function speakNumber(bingoNumber, volume = 0.8) {
  if (bingoNumber && bingoNumber !== 'FREE') {
    const instant = playDecoded(bingoNumber, volume);
    if (instant) return instant;
  }

  // Not preloaded yet (or no Web Audio support) — stream the file as before
  return new Promise((resolve, reject) => {
    if (!bingoNumber || bingoNumber === 'FREE') {
      return resolve();
    }

    // Try multiple formats in order of preference
    const formats = VOICE_FORMATS;
    let audio = null;
    let currentFormatIndex = 0;

    const tryNextFormat = () => {
      if (currentFormatIndex >= formats.length) {
        console.warn(`No audio file found for ${bingoNumber} in any supported format`);
        return reject(new Error(`Audio file not found for ${bingoNumber}`));
      }

      const format = formats[currentFormatIndex];
      audio = new Audio(`/sounds/numbers/${bingoNumber}.${format}`);
      audio.volume = volume;

      // Handle successful playback
      audio.onended = () => {
        resolve();
      };

      // Handle errors (file not found, try next format)
      audio.onerror = (event) => {
        currentFormatIndex++;
        tryNextFormat();
      };

      // Start playback
      audio.play().catch(err => {
        // If play() fails, try next format
        currentFormatIndex++;
        tryNextFormat();
      });
    };

    tryNextFormat();
  });
}
