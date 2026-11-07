const fs = require('fs');
const lines = fs.readFileSync('game/engine.js', 'utf8').split('\n');

// Line 687 (0-indexed 686): restore console.log with backtick template literal  
const bt = String.fromCharCode(96);
lines[686] = '            console.log(' + bt + '[BINGO MISS] userId=${userId} cardId=${cardId} - invalid claim, game continues.' + bt + ');';

// Line 688 (0-indexed 687): restore return with correct Ethiopian text
lines[687] = '            return { success: false, message: \u00271 \u12dd\u130d \u12ed\u12dd\u130d\u1275\u0027 }; ';

console.log('LINE 687:', JSON.stringify(lines[686]));
console.log('LINE 688:', JSON.stringify(lines[687]));

fs.writeFileSync('game/engine.js', lines.join('\n'), 'utf8');
console.log('Done.');
