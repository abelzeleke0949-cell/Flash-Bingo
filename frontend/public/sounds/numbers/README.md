# Bingo Number Audio Files

This folder contains audio files for all 75 bingo numbers spoken in Amharic.

## File Naming Convention
- Format: `{LETTER}{NUMBER}.wav` (also supports `.m4a`, `.mp3`, `.ogg`)
- Examples: `B1.wav`, `B2.wav`, ..., `B15.wav`, `I16.wav`, ..., `O75.wav`
- The app checks formats in this order: `.wav` → `.m4a` → `.mp3` → `.ogg`, so `.wav` files are picked up automatically — just drop them in this folder with the matching filename.

## Required Files (75 total)
```
B: B1.wav through B15.wav   (15 files)
I: I16.wav through I30.wav  (15 files)
N: N31.wav through N45.wav  (15 files)
G: G46.wav through G60.wav  (15 files)
O: O61.wav through O75.wav  (15 files)
```

## How to Generate Audio Files

### Option 1: Online TTS Services (Recommended)
1. Visit https://www.naturalreaders.com/online/ or https://ttsmp3.com/
2. Select "Amharic" language
3. For each number, type the Amharic text (see list below) and download as MP3
4. Rename the downloaded file to match the bingo number (e.g., B1.mp3)

### Option 2: Google Cloud TTS (High Quality)
1. Use the script `generate-audio.js` (see below)
2. Requires Google Cloud account with TTS API enabled
3. Run: `node generate-audio.js`

### Option 3: Manual Recording
1. Record yourself or someone speaking each number in Amharic
2. Use a voice recorder app
3. Export as MP3 files
4. Name them correctly (B1.mp3, B2.mp3, etc.)

## Amharic Text for Each Number

**B Column (1-15):**
- B1: ቢ አንድ
- B2: ቢ ሁለት
- B3: ቢ ሦስት
- B4: ቢ አራት
- B5: ቢ አምስት
- B6: ቢ ስድስት
- B7: ቢ ሰባት
- B8: ቢ ስምንት
- B9: ቢ ዘጠኝ
- B10: ቢ አስር
- B11: ቢ አስራ አንድ
- B12: ቢ አስራ ሁለት
- B13: ቢ አስራ ሦስት
- B14: ቢ አስራ አራት
- B15: ቢ አስራ አምስት

**I Column (16-30):**
- I16: አይ አስራ ስድስት
- I17: አይ አስራ ሰባት
- I18: አይ አስራ ስምንት
- I19: አይ አስራ ዘጠኝ
- I20: አይ ሃያ
- I21: አይ ሃያ አንድ
- I22: አይ ሃያ ሁለት
- I23: አይ ሃያ ሦስት
- I24: አይ ሃያ አራት
- I25: አይ ሃያ አምስት
- I26: አይ ሃያ ስድስት
- I27: አይ ሃያ ሰባት
- I28: አይ ሃያ ስምንት
- I29: አይ ሃያ ዘጠኝ
- I30: አይ ሰላሳ

**N Column (31-45):**
- N31: ኤን ሰላሳ አንድ
- N32: ኤን ሰላሳ ሁለት
- N33: ኤን ሰላሳ ሦስት
- N34: ኤን ሰላሳ አራት
- N35: ኤን ሰላሳ አምስት
- N36: ኤን ሰላሳ ስድስት
- N37: ኤን ሰላሳ ሰባት
- N38: ኤን ሰላሳ ስምንት
- N39: ኤን ሰላሳ ዘጠኝ
- N40: ኤን አርባ
- N41: ኤን አርባ አንድ
- N42: ኤን አርባ ሁለት
- N43: ኤን አርባ ሦስት
- N44: ኤን አርባ አራት
- N45: ኤን አርባ አምስት

**G Column (46-60):**
- G46: ጂ አርባ ስድስት
- G47: ጂ አርባ ሰባት
- G48: ጂ አርባ ስምንት
- G49: ጂ አርባ ዘጠኝ
- G50: ጂ አምሳ
- G51: ጂ አምሳ አንድ
- G52: ጂ አምሳ ሁለት
- G53: ጂ አምሳ ሦስት
- G54: ጂ አምሳ አራት
- G55: ጂ አምሳ አምስት
- G56: ጂ አምሳ ስድስት
- G57: ጂ አምሳ ሰባት
- G58: ጂ አምሳ ስምንት
- G59: ጂ አምሳ ዘጠኝ
- G60: ጂ ስልሳ

**O Column (61-75):**
- O61: ኦ ስልሳ አንድ
- O62: ኦ ስልሳ ሁለት
- O63: ኦ ስልሳ ሦስት
- O64: ኦ ስልሳ አራት
- O65: ኦ ስልሳ አምስት
- O66: ኦ ስልሳ ስድስት
- O67: ኦ ስልሳ ሰባት
- O68: ኦ ስልሳ ስምንት
- O69: ኦ ስልሳ ዘጠኝ
- O70: ኦ ሰባ
- O71: ኦ ሰባ አንድ
- O72: ኦ ሰባ ሁለት
- O73: ኦ ሰባ ሦስት
- O74: ኦ ሰባ አራት
- O75: ኦ ሰባ አምስት

## Audio Specifications
- Format: MP3
- Sample Rate: 22050 Hz or 44100 Hz
- Bitrate: 64 kbps or higher
- Mono or Stereo
- Duration: 1-3 seconds per file

## Testing
Once files are added, the app will automatically play them when numbers are called during a game.
If a file is missing, check the browser console for errors.
