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
  return new Promise((resolve, reject) => {
    if (!bingoNumber || bingoNumber === 'FREE') {
      return resolve();
    }

    // Try multiple formats in order of preference
    const formats = ['m4a', 'mp3', 'ogg', 'wav'];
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
