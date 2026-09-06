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
 * Speak a bingo number using Web Speech API
 * @param {string} bingoNumber - Format: "B15", "N42", etc.
 * @param {number} rate - Speech rate (0.1-10, default 0.9 for clarity)
 * @param {number} pitch - Speech pitch (0-2, default 1)
 * @returns {Promise<void>}
 */
export function speakNumber(bingoNumber, rate = 0.9, pitch = 1) {
  return new Promise((resolve, reject) => {
    if (!('speechSynthesis' in window)) {
      console.warn('Web Speech API not supported in this browser');
      return reject(new Error('Speech synthesis not supported'));
    }

    const text = numberToAmharic(bingoNumber);
    if (!text) return reject(new Error('Invalid bingo number'));

    // Cancel any ongoing speech
    window.speechSynthesis.cancel();

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'am-ET'; // Amharic (Ethiopia)
    utterance.rate = rate;
    utterance.pitch = pitch;
    utterance.volume = 1;

    utterance.onend = () => resolve();
    utterance.onerror = (event) => {
      console.error('Speech synthesis error:', event);
      reject(event);
    };

    window.speechSynthesis.speak(utterance);
  });
}
