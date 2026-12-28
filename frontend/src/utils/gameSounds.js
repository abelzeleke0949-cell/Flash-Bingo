// Plays pre-recorded voice clips for game events (start / end).
// Audio files should be placed in /public/sounds/events/
// Supports formats: .m4a, .wav, .mp3, .ogg — tried in that order.
// Expected filenames: game-start.wav, game-end.m4a
import { loadVoice, playVoice } from './voicePlayer';

const GAME_START = '/sounds/events/game-start';
const GAME_END = '/sounds/events/game-end';

/** Load both clips into memory, in the background. */
export function preloadGameSounds() {
  [GAME_START, GAME_END].forEach(path => loadVoice(path).catch(() => { /* retried when it's played */ }));
}

export function playGameStart(volume = 0.8) {
  return playVoice(GAME_START, volume);
}

export function playGameEnd(volume = 0.8) {
  return playVoice(GAME_END, volume);
}
