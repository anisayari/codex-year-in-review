// Only words in this public vocabulary may be printed. Never quote arbitrary log text.
const pairs = [
  ['teh', 'the'], ['taht', 'that'], ['adn', 'and'], ['hte', 'the'],
  ['jsut', 'just'], ['thsi', 'this'], ['wiht', 'with'], ['shoudl', 'should'],
  ['woudl', 'would'], ['becuase', 'because'], ['recieve', 'receive'],
  ['seperate', 'separate'], ['definately', 'definitely'], ['funtion', 'function'],
  ['retrun', 'return'], ['improt', 'import'], ['comit', 'commit'], ['upadte', 'update'],
  ['jsute', 'juste'], ['poru', 'pour'], ['puor', 'pour'], ['avce', 'avec'],
  ['fiare', 'faire'], ['veus', 'veux'], ['puex', 'peux'], ['ttu', 'tu'],
  ['comem', 'comme'], ['ausis', 'aussi'], ['mias', 'mais'], ['mercu', 'merci'],
  ['qeu', 'que'], ['peutx', 'peux'], ['pouruqoi', 'pourquoi'], ['fodler', 'folder'],
  ['quieor', 'quiero'], ['proque', 'porque'], ['gracais', 'gracias'], ['bittte', 'bitte'],
];
const phrases = [
  'please', 'continue', 'fix', 'again', 'thanks', 'run', 'test', 'check', 'review', 'update',
  'stp', 'merci', 'reprend', 'reprends', 'corrige', 'refais', 'ajoute', 'montre', 'relance',
  'gracias', 'sigue', 'bitte', 'weiter', 'obrigado', 'grazie', 'continua', 'danke',
];
const allowed = new Set([...pairs.flat(), ...phrases]);

export function personalText(input) {
  if (typeof input !== 'string') return '';
  const message = input.split(/^#{1,4}\s*(?:My request(?: for Codex)?|Ma demande(?: pour Codex)?)\s*:/im).at(-1)
    .replace(/<(environment_context|in-app-browser-context|app-context|ide_context|skill|user_instructions|image|file_attachment)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:user_query|user_message|user_request)>/gi, '').trim();
  if (/^(?:<[^ ]+|# (?:AGENTS\.md|Codex|In.app browser|Files mentioned)|Automation(?: ID| memory|:)|Current time:|You are (?:a|an|the) |\[(?:Pasted text|Image #|image:)|\{\s*"|\[\s*\{)/i.test(message)) return '';
  if (!/\p{L}/u.test(message)) return '';
  return message;
}

export function countWords(counts, text) {
  // Check each token once. Retrying an unanchored email regex at each byte
  // of a pasted URL or binary blob can stall annual scans on a single turn.
  const prose = text.toLowerCase()
    .replace(/\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)|~~~[\s\S]*?(?:~~~|$)/g, ' ')
    .replace(/\x60[^\x60\n]+\x60|https?:\/\/\S+|(?:[a-z]:)?[\\/]\S+/g, ' ')
    .replace(/\S+/g, token => token.includes('@') ? ' ' : token)
    .replace(/^\s*(?:>|at |const |return |function |import |def |class |[|{[]|(?:warn|error|debug)\b).*$/gim, ' ');
  for (const match of prose.matchAll(/[\p{L}\p{N}_]+/gu)) {
    const word = match[0];
    if (allowed.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
}

export function signature(counts, hours, total) {
  const byCount = (a, b) => counts.get(b) - counts.get(a);
  const typo = pairs.filter(([wrong, right]) => counts.get(wrong) >= 2 && counts.has(right))
    .sort(([a], [b]) => byCount(a, b))[0];
  if (typo) {
    return {
      title: 'Your signature typo',
      items: typo.map(word => [word, counts.get(word)]),
    };
  }
  const favorites = phrases.filter(word => counts.get(word) >= 2).sort(byCount);
  if (favorites.length >= 2) {
    return {
      title: 'Words on repeat',
      items: favorites.slice(0, 2).map(word => [word, counts.get(word)]),
    };
  }
  const daylight = hours.slice(6, 18).reduce((sum, n) => sum + n, 0);
  return {
    title: 'Day shift or night shift?',
    items: [['06–18h', daylight], ['18–06h', total - daylight]],
    unit: 'prompts',
  };
}
