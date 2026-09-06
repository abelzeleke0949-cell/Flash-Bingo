/**
 * Generate all 75 bingo number audio files in Amharic
 * 
 * This script uses Google Cloud Text-to-Speech API
 * 
 * Prerequisites:
 * 1. Install dependencies: npm install @google-cloud/text-to-speech
 * 2. Set up Google Cloud project and enable Text-to-Speech API
 * 3. Download service account key JSON and set GOOGLE_APPLICATION_CREDENTIALS env var
 * 
 * Alternative: Use the free online tool at https://ttsmp3.com/ and paste the text manually
 */

const fs = require('fs');
const path = require('path');

// Amharic number mappings
const AMHARIC_NUMBERS = {
  1: 'አንድ', 2: 'ሁለት', 3: 'ሦስት', 4: 'አራት', 5: 'አምስት',
  6: 'ስድስት', 7: 'ሰባት', 8: 'ስምንት', 9: 'ዘጠኝ', 10: 'አስር',
  11: 'አስራ አንድ', 12: 'አስራ ሁለት', 13: 'አስራ ሦስት', 14: 'አስራ አራት', 15: 'አስራ አምስት',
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

const BINGO_RANGES = {
  B: [1, 15],
  I: [16, 30],
  N: [31, 45],
  G: [46, 60],
  O: [61, 75]
};

// Generate list of all files with their text
function generateFileList() {
  const files = [];
  
  for (const [letter, [start, end]] of Object.entries(BINGO_RANGES)) {
    for (let num = start; num <= end; num++) {
      const filename = `${letter}${num}.mp3`;
      const text = `${LETTER_NAMES[letter]} ${AMHARIC_NUMBERS[num]}`;
      files.push({ filename, text, letter, num });
    }
  }
  
  return files;
}

// Save the list to a text file for manual processing
function saveTextList() {
  const files = generateFileList();
  const outputPath = path.join(__dirname, 'public', 'sounds', 'numbers', 'file-list.txt');
  
  let content = 'Bingo Number Audio Files - Amharic Text\n';
  content += '='.repeat(50) + '\n\n';
  content += 'Copy each text line and paste into https://ttsmp3.com/\n';
  content += 'Language: Amharic, then download as MP3 and rename to the filename shown\n\n';
  
  files.forEach(({ filename, text }) => {
    content += `${filename}: ${text}\n`;
  });
  
  fs.writeFileSync(outputPath, content, 'utf8');
  console.log(`✅ File list saved to: ${outputPath}`);
  console.log(`📝 Total files needed: ${files.length}`);
}

// Optionally use Google Cloud TTS (requires setup)
async function generateWithGoogleTTS() {
  try {
    const textToSpeech = require('@google-cloud/text-to-speech');
    const client = new textToSpeech.TextToSpeechClient();
    const files = generateFileList();
    const outputDir = path.join(__dirname, 'public', 'sounds', 'numbers');
    
    console.log('🎙️ Generating audio files with Google Cloud TTS...');
    
    for (const { filename, text } of files) {
      const request = {
        input: { text },
        voice: { languageCode: 'am-ET', ssmlGender: 'NEUTRAL' },
        audioConfig: { audioEncoding: 'MP3', speakingRate: 0.9 }
      };
      
      const [response] = await client.synthesizeSpeech(request);
      const outputPath = path.join(outputDir, filename);
      fs.writeFileSync(outputPath, response.audioContent, 'binary');
      console.log(`✅ Generated: ${filename}`);
    }
    
    console.log(`\n🎉 All ${files.length} files generated successfully!`);
  } catch (err) {
    console.error('❌ Error:', err.message);
    console.log('\n💡 Tip: Make sure you have:');
    console.log('   1. npm install @google-cloud/text-to-speech');
    console.log('   2. GOOGLE_APPLICATION_CREDENTIALS environment variable set');
    console.log('\n   Or use the manual method with the generated file-list.txt');
  }
}

// Main
const args = process.argv.slice(2);

if (args.includes('--google')) {
  generateWithGoogleTTS();
} else {
  console.log('📋 Generating file list for manual audio creation...\n');
  saveTextList();
  console.log('\n📖 Next steps:');
  console.log('   1. Open: frontend/public/sounds/numbers/file-list.txt');
  console.log('   2. Visit: https://ttsmp3.com/');
  console.log('   3. Select language: Amharic');
  console.log('   4. Copy each text line, generate MP3, download and rename');
  console.log('\n   Or run: node generate-audio-files.js --google (requires Google Cloud setup)');
}
