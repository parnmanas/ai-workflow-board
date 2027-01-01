import { INITIALS, searchForm } from './contact-names';
import { phoneKey } from './contact-phones';

/** What of a person is searched: lines of names, of companies, mail and addresses, and of numbers; and memo with tags. */
export interface Findable { names: string; words: string; numbers: string; notes: string }

/** ㄱ also finds 까: most keyboards hide the doubled consonant behind Shift. */
const DOUBLED: Record<string, string> = { ㄱ: 'ㄲ', ㄷ: 'ㄸ', ㅂ: 'ㅃ', ㅅ: 'ㅆ', ㅈ: 'ㅉ' };
const FINALS = ['', ...'ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ'];
/** Two consonants a keyboard draws as one: whoever types ㄱㅅ for 김수 gets ㄳ. */
const PAIRS: Record<string, string> = { ㄳ: 'ㄱㅅ', ㄵ: 'ㄴㅈ', ㄶ: 'ㄴㅎ', ㄺ: 'ㄹㄱ', ㄻ: 'ㄹㅁ', ㄼ: 'ㄹㅂ', ㄽ: 'ㄹㅅ', ㄾ: 'ㄹㅌ', ㄿ: 'ㄹㅍ', ㅀ: 'ㄹㅎ', ㅄ: 'ㅂㅅ' };

const syllable = (code: number) => String.fromCharCode(0xac00 + code);
const beginningWith = (consonant: string) => [consonant, DOUBLED[consonant]].filter(Boolean).map(char => INITIALS.indexOf(char) * 588).map(at => `${syllable(at)}-${syllable(at + 587)}`).join('');

/**
 * What a word finds: ㄱㄷㅎ and 김ㄷㅎ find 김동현, and so does 김동혀, a syllable on its way. `halfway` also reads 이숭 as 이수 and the
 * ㅇ of the next syllable, which is how a keyboard shows 이수아 before its last vowel.
 */
function patternOf(word: string, halfway: boolean): string {
  const chars = [...word];
  return chars.map((char, at) => {
    if (INITIALS.includes(char)) return `[${char}${beginningWith(char)}]`;
    const code = char.charCodeAt(0) - 0xac00;
    if (at < chars.length - 1 || code < 0 || code >= 11_172) return char.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
    const final = FINALS[code % 28];
    if (!final) return `[${char}-${syllable(code + 27)}]`;
    if (!halfway) return char;
    const [stays, next] = PAIRS[final] ?? ['', final];
    return `(?:${char}|${syllable(code - code % 28 + FINALS.indexOf(stays))}[${beginningWith(next)}])`;
  }).join('');
}

interface Word { text: string; digits: string; spelled: boolean; begins: RegExp; inside: RegExp }

function wordsOf(query: string, halfway: boolean): Word[] {
  const text = query.normalize('NFC').trim();
  // +82 10 0000 1234 is one number, not four words.
  const parts = /^[+(]?\d[\d\s().-]*$/.test(text) ? [phoneKey(text)] : text.split(/\s+/).filter(Boolean);
  return parts.map(part => {
    const word = part.replace(/[ㄳ-ㅄ]/g, char => PAIRS[char] ?? char).split(/([ㄱ-ㅎ]+)/).map((piece, at) => at % 2 ? piece : searchForm(piece)).join('');
    const pattern = patternOf(word, halfway);
    return { text: word, digits: /^\+?[\d().-]+$/.test(part) ? phoneKey(part) : '', spelled: !/[ㄱ-ㅎ]/.test(word), begins: new RegExp(`\n${pattern}`, 'u'), inside: new RegExp(pattern, 'u') };
  }).filter(word => word.text);
}

/** How well a person fits a word: 0 is the best, -1 not at all. */
function fit({ names, words, numbers, notes }: Findable, word: Word): number {
  if (names.includes(`\n${word.text}\n`)) return 0;
  if (names.includes(`\n${word.text}`)) return 1;
  if (word.digits && numbers.includes(`${word.digits}\n`)) return 1;
  if (word.begins.test(names)) return 2;
  if (names.includes(word.text) || (word.digits && numbers.includes(word.digits))) return 3;
  if (word.inside.test(names)) return 4;
  if (words.includes(word.text)) return 5;
  if (word.inside.test(words)) return 6;
  return word.spelled && notes.includes(word.text) ? 7 : -1;
}

/** Everybody in whom every word of the query is found, with how well they fit (smaller is better). */
export function findPeople<T extends Findable>(people: T[], query: string): { person: T; score: number }[] {
  for (const halfway of [false, true]) {
    const words = wordsOf(query, halfway);
    if (!words.length) return [];
    const found: { person: T; score: number }[] = [];
    for (const person of people) {
      let score = 0;
      for (const word of words) {
        const fits = fit(person, word);
        score = fits < 0 ? -1 : score + fits;
        if (score < 0) break;
      }
      if (score >= 0) found.push({ person, score });
    }
    if (found.length || halfway) return found;
  }
  return [];
}

/** The lines of a search column, each between line breaks. */
export const findable = (searchText: string, memo: string, tags: string[]): Findable => {
  const [names = '', words = '', numbers = ''] = searchText.split('\n\n');
  return { names: `\n${names}\n`, words: `\n${words}\n`, numbers: `\n${numbers}\n`, notes: [memo, ...tags.map(tag => `#${tag}`)].join('\n').normalize('NFKC').toLowerCase() };
};
