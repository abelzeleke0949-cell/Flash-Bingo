// Fixed Amharic answers for the help chat's question buttons. These answer
// instantly and cost nothing; anything else goes to the AI assistant
// (backend/services/chatAssistant.js), which works from the same facts —
// keep the two in step when a rule changes.
import { linesRequired, maxCardsPerPlayer } from './bingoWin';

// The rooms, as in RoomSelection.jsx
const STAKES = [5, 10, 30];
// House share of card sales per room — client copy of the server's
// COMMISSION_RATE_BY_STAKE (backend/game/engine.js)
const HOUSE_PERCENT = { 5: 40 };
const housePercent = (stake) => HOUSE_PERCENT[stake] ?? 20;

// "5 እና 10 ብር" — rooms that share a value, listed together
function joinStakes(stakes) {
  return stakes.length === 1
    ? `${stakes[0]} ብር`
    : `${stakes.slice(0, -1).join('፣ ')} እና ${stakes[stakes.length - 1]} ብር`;
}

// One bullet per distinct value, e.g. "• 5 እና 10 ብር: 1 መስመር"
function byRoom(valueFor, format) {
  const groups = new Map();
  for (const stake of STAKES) {
    const value = valueFor(stake);
    groups.set(value, [...(groups.get(value) || []), stake]);
  }
  return [...groups].map(([value, stakes]) => `• ${joinStakes(stakes)}: ${format(value)}`).join('\n');
}

export const HELP_GREETING =
  'ሰላም! 👋 እኔ የLight Bingo ረዳት ነኝ። ከታች ካሉት ጥያቄዎች አንዱን ይምረጡ ወይም የራስዎን ጥያቄ ይጻፉ።';

export const HELP_FAQ = [
  {
    question: 'እንዴት ነው የምጫወተው?',
    answer:
      '1. ክፍል (የካርድ ዋጋ) ይምረጡ።\n' +
      '2. የ45 ሰከንድ ቆጠራው ሳያልቅ ካርድ መርጠው ይግዙ። ዋጋው ከሂሳብዎ ይቀነሳል።\n' +
      '3. ጨዋታው ሲጀምር በየ3.5 ሰከንዱ አንድ ቁጥር ይጠራል። የተጠራውን ቁጥር ካርድዎ ላይ ይንኩ (ወይም አውቶ-ፕሌይን ያብሩ)።\n' +
      '4. የክፍሉን የመስመር ብዛት ሲያሟሉ BINGO ይጫኑ!',
  },
  {
    question: 'ለማሸነፍ ስንት መስመር ያስፈልጋል?',
    answer:
      byRoom(linesRequired, (n) => `${n} መስመር`) + '\n\n' +
      'መስመር ማለት ሙሉ አግድም፣ ቁመታዊ ወይም ሰያፍ (5 ቁጥሮች) ነው። መሃል ያለው FREE እንደተመረጠ ይቆጠራል። ' +
      '4ቱ ማዕዘኖች አንድ ላይ እንደ አንድ መስመር ይቆጠራሉ።',
  },
  {
    question: 'በአንድ ዙር ስንት ካርድ መግዛት እችላለሁ?',
    answer: byRoom(maxCardsPerPlayer, (n) => `እስከ ${n} ካርድ`),
  },
  {
    question: 'ገንዘብ እንዴት አስገባለሁ?',
    answer:
      'በቦቱ ላይ /deposit (ወይም "Deposit 💰") ይጫኑ። ከ20 እስከ 10,000 ብር ማስገባት ይችላሉ።\n\n' +
      '• ቴሌብር: ወደ 0973047204 ይላኩ — በቦቱ ላይ በተመዘገቡበት ስልክ ቁጥር ብቻ። ገንዘቡ በራሱ ወዲያውኑ ይገባል፤ የትራንዛክሽን ቁጥር አያስፈልግም።\n' +
      '• CBE: የሚልኩበትን የCBE አካውንት በቦቱ ያስመዝግቡ፣ ከዚያ ቦቱ ወደሚያሳይዎት አካውንት ይላኩ።',
  },
  {
    question: 'ገንዘብ እንዴት አወጣለሁ?',
    answer:
      'በቦቱ ላይ /withdraw (ወይም "Withdraw 💸") ይጫኑና ቴሌብር፣ CBE ወይም ሌላ ባንክ ይምረጡ። ዝቅተኛው 50 ብር ነው።\n\n' +
      'መጠኑ ከሂሳብዎ ይያዛል፤ አስተዳዳሪ ሲያጸድቀው ይላካል።\n\n' +
      'ያስገቡት ገንዘብ እና ያሸነፉት ገንዘብ ሙሉ በሙሉ ይወጣል — በቦነስ ገንዘብ በተገዙ ካርዶች ያሸነፉትም ጭምር። ' +
      'ቦነሱ ራሱ ግን ለጨዋታ ብቻ ነው።\n\n' +
      'የመጀመሪያ ክፍያ ቦነስ ካገኙ፣ ገንዘብ ከማውጣትዎ በፊት ቢያንስ የቦነሱን ያህል ብር የሚያወጣ ካርድ መጫወት አለብዎት።',
  },
  {
    question: 'ደራሽ (ሽልማቱ) እንዴት ይሰላል?',
    answer:
      'ደራሽ = የተሸጡት ካርዶች ጠቅላላ ዋጋ ከቤቱ ድርሻ ተቀንሶ።\n\n' +
      byRoom(housePercent, (p) => `የቤቱ ድርሻ ${p}%`) + '\n\n' +
      `ለምሳሌ በ10 ብር ክፍል 10 ካርድ ከተሸጠ: 100 ብር − ${housePercent(10)} ብር = ${100 - housePercent(10)} ብር ደራሽ።\n\n` +
      'በአንድ ቁጥር ብዙ ሰው ካሸነፈ ደራሹ በእኩል ይከፋፈላል። ሽልማቱ ወዲያውኑ ሂሳብዎ ላይ ይገባል።',
  },
  {
    question: 'BINGO በሰዓቱ ካልጫንኩስ?',
    answer:
      'መስመርዎ እንደሞላ ቀጣዩ ቁጥር ከመጠራቱ በፊት BINGO መጫን አለብዎት። ' +
      'ካመለጠዎት ካርድዎ ለማሸነፍ ከበፊቱ አንድ ተጨማሪ መስመር ያስፈልገዋል።\n\n' +
      'ትክክል ያልሆነ BINGO ቢጫኑ ጨዋታው አይቆምም፤ መጫወትዎን ይቀጥላሉ።',
  },
  {
    question: 'ጓደኛ በመጋበዝ እንዴት እሸለማለሁ?',
    answer:
      'በቦቱ ላይ /invite ይጫኑና የግል መጋበዣ ሊንክዎን ያጋሩ። በሊንክዎ የተመዘገቡ 10 ጓደኞች ሲሞሉ 10 ብር ሽልማት ይወስዳሉ።\n\n' +
      'ኤጀንት ከሆኑ (/agent) የጋበዟቸው ተጫዋቾች በየዙሩ በሚገዙት እያንዳንዱ ካርድ በ10 እና በ30 ብር ክፍል 1 ብር፣ በ5 ብር ክፍል 50 ሳንቲም ኮሚሽን ያገኛሉ።',
  },
  {
    question: 'ድጋፍ እንዴት አገኛለሁ?',
    answer: 'ቴሌግራም: @LightBingoSupport\nስልክ: 0973047204',
  },
];
