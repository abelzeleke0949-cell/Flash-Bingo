// Parses "B15" → { letter: "B", num: "15" }
export function parseNumber(str) {
  if (!str || str === 'FREE') return { letter: '', num: str };
  return { letter: str[0], num: str.substring(1) };
}
