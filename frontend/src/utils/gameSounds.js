// Plays pre-recorded voice clips for game events (start / end).
// Audio files should be placed in /public/sounds/events/
// Supports formats: .wav, .m4a, .mp3, .ogg — tried in that order.
// Expected filenames: game-start.wav, game-end.wav

function playEventSound(name, volume = 0.8) {
  return new Promise((resolve, reject) => {
    const formats = ['wav', 'm4a', 'mp3', 'ogg'];
    let currentFormatIndex = 0;

    const tryNextFormat = () => {
      if (currentFormatIndex >= formats.length) {
        console.warn(`No audio file found for event "${name}" in any supported format`);
        return reject(new Error(`Audio file not found for ${name}`));
      }

      const format = formats[currentFormatIndex];
      const audio = new Audio(`/sounds/events/${name}.${format}`);
      audio.volume = volume;

      audio.onended = () => resolve();

      audio.onerror = () => {
        currentFormatIndex++;
        tryNextFormat();
      };

      audio.play().catch(() => {
        currentFormatIndex++;
        tryNextFormat();
      });
    };

    tryNextFormat();
  });
}

export function playGameStart(volume = 0.8) {
  return playEventSound('game-start', volume);
}

export function playGameEnd(volume = 0.8) {
  return playEventSound('game-end', volume);
}
