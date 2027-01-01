import { createHash } from 'node:crypto';

/** Names of people and companies (docs/contacts.md): comparing, sorting and finding them, in Korean above all. */

export const INITIALS = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
/** The heading of a doubled consonant is the single one. */
const HEADING: Record<string, string> = { ㄲ: 'ㄱ', ㄸ: 'ㄷ', ㅃ: 'ㅂ', ㅆ: 'ㅅ', ㅉ: 'ㅈ' };
const HANGUL = /[\uac00-\ud7a3]/;
const WIDE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]/;

const initialOf = (char: string) => HANGUL.test(char) ? INITIALS[Math.floor((char.charCodeAt(0) - 0xac00) / 588)] : char;

export const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

/** One width and composition for every letter. A consonant alone (ㄱ) stays one: NFKC would turn it into a part of a syllable. */
const normal = (text: string) => text.split(/([\u3131-\u318e]+)/).map((part, at) => at % 2 ? part : part.normalize('NFKC')).join('');
const clean = (text: string) => normal(text).replace(/[\u200b-\u200f\u2060\ufeff]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Lower case and, where spaces carry no meaning (김 동현), without them: the form names and words are searched in. */
export function searchForm(text: string): string {
  const plain = clean(text);
  return WIDE.test(plain) ? plain.replace(/ /g, '') : plain;
}

/** Equal for two writings of one name: 김 동현 and 김동현, "Kim, John" and "John Kim". */
export function nameKey(name: string): string {
  const plain = clean(name);
  if (WIDE.test(plain)) return plain.replace(/[\s.,·・]/g, '');
  return plain.split(/[\s,.]+/).filter(Boolean).sort().join(' ');
}

/** What people write behind a name in an address book. Words for relatives are missing on purpose: 민준 엄마 is not 민준. */
const TITLES = `회장 부회장 사장 부사장 대표 대표이사 공동대표 이사 상무 상무이사 전무 전무이사 본부장 센터장 실장 부장 차장 과장 대리 주임 계장 사원 팀장 파트장
그룹장 지점장 지사장 소장 원장 부원장 국장 처장 총장 학장 교장 교감 교수 부교수 조교수 박사 석사 선생 선생님 강사 코치 감독 기사 변호사 변리사 회계사 세무사
법무사 노무사 관세사 행정사 건축사 의사 한의사 약사 간호사 수의사 치과의사 설계사 중개사 공인중개사 목사 전도사 장로 집사 권사 신부 스님 기자 작가 피디 감사 고문
자문 위원 위원장 의원 판사 검사 매니저 디자이너 개발자 엔지니어 프로 책임 선임 수석 연구원 선임연구원 책임연구원 수석연구원 연구소장 조합장 총무 반장 통장 이장
사모님 님 씨 ceo cto cfo coo cmo vp svp evp manager director president partner dr mr mrs ms miss prof professor phd md cpa esq jr sr
社長 部長 課長 係長 主任 代表 先生 様 さん 弁護士 会計士 税理士 医師 教授 总 总经理 经理 总监 主管 律师 会计师 医生 老师 女士`.split(/\s+/);
const TITLE = new Set(TITLES.flatMap(title => HANGUL.test(title) && !title.endsWith('님') ? [title, `${title}님`] : [title]));
const LONG_FIRST = [...TITLE].filter(title => WIDE.test(title)).sort((a, b) => b.length - a.length);

export interface NameParts {
  key: string;
  /** The name without a title, a company in brackets and the like; equal to `key` when there is nothing of the kind. */
  base: string;
  /** Its words: in "가람상사 김철수 과장" the person is only one of them. */
  words: string[];
}

export function nameParts(name: string): NameParts {
  const key = nameKey(name);
  const plain = clean(name).replace(/[([{<（［【〈《「].*?[)\]}>）］】〉》」]/g, ' ');
  const words = plain.split(/[\s/,.·・_|-]+/).filter(Boolean).filter(word => !TITLE.has(word)).map(word => {
    const title = LONG_FIRST.find(ending => word.endsWith(ending) && word.length - ending.length >= 2);
    return title && HANGUL.test(word) && word.length > 3 ? word.slice(0, -title.length) : word;
  });
  const base = words.length ? nameKey(words.join(' ')) : key;
  return { key, base, words: words.map(nameKey) };
}

/** Long enough to mean one person: 김민수 or "John Kim", but not 엄마 or "John". */
export const isFullName = (key: string): boolean => WIDE.test(key) ? [...key].length >= 3 && [...key].length <= 12 : key.includes(' ');

const LEGAL_FORM = /주식회사|유한회사|유한책임회사|합자회사|합명회사|재단법인|사단법인|협동조합|株式会社|有限会社|合同会社|股份有限公司|有限责任公司|有限公司|\((?:주|유|재|사|합|株|有)\)|\b(?:inc|incorporated|corp|corporation|co|company|ltd|limited|llc|gmbh|plc|pte|pty)\b/g;

/** Equal for ㈜가람상사, 주식회사 가람상사 and 가람상사. */
export function companyKey(name: string): string {
  const plain = clean(name);
  const bare = plain.replace(LEGAL_FORM, ' ').replace(/[^\p{L}\p{N}]/gu, '');
  return bare || plain.replace(/[^\p{L}\p{N}]/gu, '');
}

/** The part of a name that decides its place: without signs and (주) in front, with É beside E, and ㅇㅇ beside 아아. */
const placed = (name: string): string[] => [...clean(name).replace(/^(?:\((?:주|유|재|사|합|株|有)\)|주식회사|株式会社)\s*(?=.)/, '').replace(/^[^\p{L}\p{N}]+/u, '')].map(char =>
  INITIALS.includes(char) ? String.fromCharCode(0xac00 + INITIALS.indexOf(char) * 588) : HANGUL.test(char) ? char : char.normalize('NFD').replace(/[\u0300-\u036f]/g, ''));

/** The heading a name stands under. */
export function groupOf(name: string): string {
  const first = placed(name)[0] ?? '';
  if (HANGUL.test(first)) return HEADING[initialOf(first)] ?? initialOf(first);
  if (/^[a-z]/.test(first)) return first[0].toUpperCase();
  if (/^[\u3040-\u30ff]/.test(first)) return 'あ';
  return /^\p{L}/u.test(first) ? '漢' : '#';
}

/** Hangul, Latin, Kana, other letters, then the rest. In hex digits, which every database sorts alike. */
export function sortKey(name: string): string {
  const group = groupOf(name);
  const rank = /[ㄱ-ㅎ]/.test(group) ? 1 : /[A-Z]/.test(group) ? 2 : group === 'あ' ? 3 : group === '漢' ? 4 : 5;
  return rank + placed(name).slice(0, 24).join('').split('').map(unit => unit.charCodeAt(0).toString(16).padStart(4, '0')).join('');
}
