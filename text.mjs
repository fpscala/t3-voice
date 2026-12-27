// Turn an agent reply (markdown) into text that is pleasant to hear, then split into sentences.

export function toSpeakable(md) {
  return md
    .replace(/```[\s\S]*?```/g, ' (kod bloki ekranda). ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' havola ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/^\s*\|.*\|\s*$/gm, '')          // markdown tables
    .replace(/_/g, ' ')
    .replace(/[*~>]+/g, '')
    .replace(/\s+[—–]\s+/g, ', ')
    .replace(/([.!?…])\s*\n\s*/g, '$1 ')
    .replace(/([:;])\s*\n\s*/g, '. ')
    .replace(/\s*\n\s*/g, '. ')
    .replace(/[:,;]\s*\./g, '.')
    .replace(/\.(\s*\.)+/g, '.')
    .replace(/^[.,;:!?…\s]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Split on sentence ends, keep chunks 20..400 chars so each TTS call is short and starts fast. */
export function splitSentences(text, { min = 20, max = 400 } = {}) {
  const raw = text.split(/(?<=[.!?…])\s+/).map(s => s.trim()).filter(Boolean);
  const out = [];
  for (const s of raw) {
    const parts = s.length > max ? s.match(new RegExp(`.{1,${max}}(?:\\s|$)`, 'g')).map(p => p.trim()) : [s];
    for (const p of parts) {
      if (out.length && out[out.length - 1].length < min) out[out.length - 1] += ' ' + p; else out.push(p);
    }
  }
  return out.filter(s => /[\p{L}\p{N}]/u.test(s));
}

// English terms the Uzbek model regularly mishears. Only spellings that are not Uzbek words: "pul" (money) must stay.
const TERMS = [
  [/(?<!\p{L})sammit kush(?!\p{L})/giu, 'commit push'],
  [/(?<!\p{L})kommentus(?!\p{L})/giu, 'commit push'],
  [/(?<!\p{L})kom+it(?=(?:ni|ga|da|dan|lar|la|lab)?(?!\p{L}))/giu, 'commit'],
  [/(?<!\p{L})pul re[kq]v?uest/giu, 'pull request'],
  [/(?<!\p{L})merji(?= qil)/giu, 'merge'],
  [/(?<!\p{L})sho[ʻ'‘’]?r(?:tat|tkat)/giu, 'shortcut'],
  [/(?<!\p{L})taypun(?=(?:da|ga|ni|dan)?(?!\p{L}))/giu, 'Typhon'],
  [/(?<!\p{L})comput mode(?!\p{L})/giu, 'compact mode'],
];
export const fixTerms = t => TERMS.reduce((s, [re, to]) => s.replace(re, to), t);
