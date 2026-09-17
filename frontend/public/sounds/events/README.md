# Game Event Audio Files

Voice clips played for game events (not per-number calls — see `../numbers/` for those).

## Files Needed
- `game-start.wav` — played when a game transitions from waiting/countdown to active
- `game-end.wav` — played when a game ends (winner announced or round settled)

## File Naming Convention
- Format: `{event}.wav` (also supports `.m4a`, `.mp3`, `.ogg`)
- The app checks formats in this order: `.wav` → `.m4a` → `.mp3` → `.ogg`

## Audio Specifications
- Format: WAV (or MP3/M4A/OGG)
- Sample Rate: 22050 Hz or 44100 Hz
- Mono or Stereo
- Duration: 1-4 seconds
