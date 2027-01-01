import { excelDay, MAX_COLUMNS, readXlsx, XlsxReadError } from '../../../common/xlsx-read';
import type { PersonData, PersonExtra, PersonJob, PersonPhone, PersonPlace } from '../contact-types';
import type { FilePerson } from './people-file';
import { decodeText } from './text-bytes';
import { fullName, phoneTypeOf, placeTypeOf } from './vcard';

/** What a column can hold. `skip`: nothing of interest. */
export const COLUMN_FIELDS = ['name', 'family', 'given', 'nickname', 'company', 'department', 'title', 'mobile', 'work_phone', 'home_phone', 'main_phone', 'fax', 'phone', 'email', 'address', 'birthday', 'url', 'note', 'group', 'extra', 'skip'] as const;
export type ColumnField = typeof COLUMN_FIELDS[number];

export interface FileColumn {
  index: number;
  /** The words above the column and an example from it, for the owner to recognise it by. */
  header: string;
  sample: string;
  field: ColumnField;
  /** The field was recognised by the header, not guessed or left out. */
  known: boolean;
}

/**
 * Headers of Remember, Google, Outlook, Apple, Naver and of AWB's own export, in four languages. Nobody here has seen a file
 * from Remember yet, so the words are many; what is not among them, the owner assigns in the preview.
 */
const HEADERS: [ColumnField, RegExp][] = [
  ['skip', /^(?:no|번호|순번|#|id|등록일|등록일시|생성일|수정일|최근수정일|명함등록일|명함첩|언어|사진|photo|language|private|sensitivity|priority|mileage|user\d|gender|성별|source|출처|出所|来源|즐겨찾기|favorite|お気に入り|收藏|awbid)$/],
  ['name', /^(?:이름|성명|성함|이름성명|표시이름|고객명|담당자|담당자명|연락처이름|명함이름|name|fullname|displayname|contactname|fileas|氏名|名前|姓名|联系人|名称)$/],
  ['family', /^(?:성|lastname|familyname|surname|姓)$/], ['given', /^(?:이름만|firstname|givenname|名)$/],
  ['nickname', /^(?:별명|닉네임|nickname|ニックネーム|昵称|영문이름|영어이름|영문명|englishname)$/],
  ['company', /^(?:회사|회사명|회사이름|직장|소속|상호|기업|기업명|업체|업체명|기관|기관명|company|companyname|organi[sz]ation\d*(?:name)?|会社|会社名|勤務先|公司|单位)$/],
  ['department', /^(?:부서|부서명|팀|소속부서|department|organi[sz]ation\d*department|部署|部門|部门)$/],
  ['title', /^(?:직함|직책|직위|직급|직책직위|직급직책|title|jobtitle|position|organi[sz]ation\d*title|role|役職|肩書|职位|职务|职称)$/],
  ['mobile', /^(?:휴대폰|휴대전화|핸드폰|휴대폰번호|휴대전화번호|핸드폰번호|휴대번호|모바일|mobile|mobilephone|mobilenumber|cell|cellphone|cellular|携帯|携帯電話|携帯番号|手机|手机号|手机号码|移动电话)\d*$/],
  ['fax', /^(?:팩스|팩스번호|회사팩스|fax|faxnumber|businessfax|workfax|homefax|otherfax|ファックス|fax番号|传真)\d*$/],
  ['work_phone', /^(?:회사전화|회사전화번호|직장전화|직장전화번호|사무실|사무실전화|유선전화|유선전화번호|유선|내선|내선번호|일반전화|businessphone|workphone|officephone|companyphone|companymainphone|勤務先電話|会社電話|工作电话|办公电话|公司电话)\d*$/],
  ['main_phone', /^(?:대표번호|대표전화|대표전화번호|mainphone|代表電話|代表番号|总机)\d*$/],
  ['home_phone', /^(?:집전화|집|자택|자택전화|집전화번호|homephone|自宅電話|家庭电话|住宅电话)\d*$/],
  ['phone', /^(?:전화|전화번호|연락처|번호|tel|telephone|phone|phonenumber|primaryphone|otherphone|電話|電話番号|电话|电话号码|기타전화|다른전화|その他の電話|其他电话)\d*$/],
  ['email', /^(?:이메일|이메일주소|메일|메일주소|전자우편|전자메일|email|emailaddress|mail|mailaddress|メール|メールアドレス|邮箱|电子邮件|邮件)\d*$/],
  ['address', /^(?:주소|회사주소|집주소|직장주소|자택주소|소재지|address|businessaddress|homeaddress|住所|地址)\d*$/],
  ['birthday', /^(?:생일|생년월일|birthday|birthdate|dateofbirth|誕生日|生日)$/],
  ['url', /^(?:홈페이지|웹|웹사이트|사이트|url|website|webpage|homepage|web|ウェブ|ウェブサイト|网站|网址|主页)\d*$/],
  ['note', /^(?:메모|비고|노트|설명|참고|note|notes|memo|remark|remarks|description|comments?|メモ|備考|备注|说明)$/],
  ['group', /^(?:그룹|그룹명|태그|분류|카테고리|라벨|label|labels|group|groups|groupmembership|tag|tags|categories|category|グループ|タグ|分组|标签)$/],
];
const headerKey = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s()[\]{}·・/_.:*'"-]/g, '');
/** For headers made of several words, such as "전화번호(휴대)" or "Office Phone No.". */
const LOOSE: [ColumnField, RegExp][] = [
  ['fax', /팩스|fax|传真/], ['mobile', /휴대|핸드폰|mobile|cellphone|携帯|手机/], ['email', /메일|email|メール|邮箱|邮件/], ['work_phone', /(?:회사|직장|사무실|office|work|business|会社|公司).*(?:전화|phone|tel|電話|电话)|(?:전화|phone|tel|電話|电话).*(?:회사|직장|사무실|office|work|会社|公司)/],
  ['home_phone', /(?:집|자택|home|自宅|家庭).*(?:전화|phone|tel|電話|电话)|(?:전화|phone|tel|電話|电话).*(?:집|자택|home|自宅|家庭)/], ['phone', /전화|연락처|phone|telephone|電話|电话/], ['address', /주소|address|住所|地址/],
];
const fieldOf = (header: string): ColumnField | null => {
  const key = headerKey(header);
  return (HEADERS.find(([, pattern]) => pattern.test(key)) ?? (key.length <= 24 ? LOOSE.find(([, pattern]) => pattern.test(key)) : undefined))?.[0] ?? null;
};

/** Google numbers its columns: "Phone 1 - Label", "Phone 1 - Value", "Address 1 - Formatted". */
const NUMBERED = /^(phone|e-?mail|address|website|event|relation|custom field) (\d+) - (type|label|value|formatted)$/i;
const NUMBERED_FIELD: Record<string, ColumnField> = { phone: 'phone', email: 'email', address: 'address', website: 'url', event: 'extra', relation: 'extra', 'custom field': 'extra' };
const numbered = (header: string) => {
  const match = NUMBERED.exec(header.trim());
  return match && { kind: match[1].toLowerCase().replace('e-mail', 'email'), key: `${match[1]}${match[2]}`.toLowerCase().replace('e-mail', 'email'), label: /^(?:type|label)$/i.test(match[3]) };
};

/** Rows of a text file: commas, semicolons or tabs, with quotes around what contains them. */
export function readCsv(bytes: Buffer, maxRows = 50_000): string[][] {
  const text = decodeText(bytes).replace(/^\ufeff/, '');
  const head = text.slice(0, 20_000).replace(/"(?:[^"]|"")*"/g, '').split(/\r\n|\n|\r/).slice(0, 10).join('\n');
  const separator = [',', '\t', ';'].map(char => ({ char, count: head.split(char).length })).sort((a, b) => b.count - a.count)[0].char;
  const rows: string[][] = [];
  // A cell is taken in pieces, `from` where the next one begins: letter by letter a large one would need forty times its size.
  let [row, cell, from, quoted, blank]: [string[], string, number, boolean, boolean] = [[], '', 0, false, true];
  const endCell = (at: number) => { if (row.length < MAX_COLUMNS) row.push(cell + text.slice(from, at)); [cell, from, blank] = ['', at + 1, true]; };
  const endRow = (at: number) => { endCell(at); if (row.some(value => value.trim())) rows.push(row); row = []; };
  for (let at = 0; at < text.length && rows.length < maxRows; at++) {
    const char = text[at];
    if (quoted) {
      if (char !== '"') continue;
      if (text[at + 1] === '"') { cell += text.slice(from, ++at); from = at + 1; } else { cell += text.slice(from, at); [from, quoted] = [at + 1, false]; }
    } else if (char === '"' && blank) { [cell, from, quoted, blank] = ['', at + 1, true, false]; }
    else if (char === separator) endCell(at);
    else if (char === '\n' || char === '\r') { endRow(at); if (char === '\r' && text[at + 1] === '\n') from = ++at + 1; } else if (blank && char.trim()) blank = false;
  }
  if (rows.length < maxRows && (row.length || from < text.length || cell)) endRow(text.length);
  return rows;
}

const PHONE = /^[+(]?\d[\d\s().~-]{6,}$/;
const MAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
/** Days, and what Korea numbers businesses and residents with: made of the same signs as a phone number. */
const NO_PHONE = /^(?:(?:19|20)\d\d[-.\s]{0,2}(?:0?[1-9]|1[0-2])[-.\s]{0,2}(?:0?[1-9]|[12]\d|3[01])\.?|\d{3}-\d\d-\d{5}|\d{6}-\d{7})$/;
/** A number to dial, and not a staff number or an amount: it begins like one, or its parts are set apart. */
const isPhone = (value: string) => PHONE.test(value) && !NO_PHONE.test(value) && (/^(?:[+(0]|82|1[5-8]\d{6}$|1\d{8,10}$)/.test(value) || /\d[-\s.()]+\d/.test(value));
/** What a column looks like whose header says nothing. */
function guess(values: string[]): ColumnField {
  const filled = values.map(value => value.trim()).filter(Boolean);
  const most = (is: (value: string) => boolean, share = 0.6) => filled.length > 0 && filled.filter(is).length / filled.length > share;
  if (most(value => MAIL.test(value))) return 'email';
  if (most(isPhone)) return most(value => /^(?:\+?82[-\s]?|0)?1[016789]/.test(value)) ? 'mobile' : 'phone';
  if (most(value => /^(?:https?:\/\/|www\.)/i.test(value))) return 'url';
  return most(value => /^[\uac00-\ud7a3]{2,4}$/.test(value), 0.7) ? 'name' : 'skip';
}
const REACHES: readonly ColumnField[] = ['mobile', 'phone', 'email'], NAMES: readonly (ColumnField | null)[] = ['name', 'family', 'given'];
/** Beside a column of family names and none of given names, these hold the given name only. */
const GIVEN = /^(?:이름|name|名前)$/;

export interface PeopleTable { columns: FileColumn[]; people: FilePerson[] }

/** People of a table. `chosen` holds what the owner assigned to columns in the preview. */
export function readTable(rows: string[][], chosen: Map<number, ColumnField> = new Map()): PeopleTable {
  // Above the headers there may be a title. The row with the most known words is the one.
  const scored = rows.slice(0, 15).map((row, at) => ({ at, known: new Set(row.map(cell => numbered(cell)?.key ?? fieldOf(cell)).filter(Boolean)).size })).sort((a, b) => b.known - a.known || a.at - b.at)[0];
  const speaks = (cell: string) => PHONE.test(cell.trim()) || MAIL.test(cell.trim());
  // Words nobody knows are headers all the same when numbers or mail addresses stand below them.
  const above = (rows[0] ?? []).some((cell, at) => cell.trim() && !speaks(cell) && REACHES.includes(guess(rows.slice(1, 50).map(row => row[at] ?? ''))));
  const header = scored && scored.known >= 2 ? scored.at : scored?.known === 1 && !rows[scored.at].some(speaks) ? scored.at : above && !rows[0].some(speaks) ? 0 : -1;
  const body = rows.slice(header + 1);
  const width = Math.max(0, ...rows.slice(0, 200).map(row => row.length));
  const labels = new Map<string, number>();
  const titles = Array.from({ length: width }, (_, index) => header < 0 ? '' : (rows[header][index] ?? '').replace(/\s+/g, ' ').trim());
  // A name is guessed only where neither a header nor the owner tells it, and once: another column of short Korean words is a company or a place.
  let named = [...titles.map(fieldOf), ...chosen.values()].some(field => NAMES.includes(field));
  const columns: FileColumn[] = titles.map((title, index) => {
    const values = body.map(row => row[index] ?? '').filter(value => value.trim()).slice(0, 50);
    const google = numbered(title);
    if (google?.label) labels.set(google.key, index);
    const looks = guess(values);
    let known = google ? (google.label ? 'skip' : NUMBERED_FIELD[google.kind]) : fieldOf(title);
    // "번호" counts the rows, or it is the phone number. What stands below it tells.
    if (known === 'skip' && !google && REACHES.includes(looks)) known = null;
    let field = known ?? looks;
    if (!known && field === 'name') { if (named) field = 'skip'; named = true; }
    field = chosen.get(index) ?? field;
    const sample = (values[0] ?? '').replace(/\s+/g, ' ').trim();
    return { index, header: title.slice(0, 100), sample: (field === 'birthday' ? birthdayText(sample) : sample).slice(0, 60), field, known: known !== null || chosen.has(index) };
  }).filter(column => column.sample);
  const has = (field: ColumnField) => columns.some(column => column.field === field);
  const given = has('family') && !has('given') && columns.find(({ index, field, header }) => field === 'name' && !chosen.has(index) && GIVEN.test(headerKey(header)));
  if (given) given.field = 'given';
  // Of two columns for the same thing the first counts, and before both the one the owner named.
  const first = [...columns].sort((a, b) => Number(chosen.has(b.index)) - Number(chosen.has(a.index)));
  const people = body.map(row => personOf(row, first, labels, rows[header] ?? [], [...chosen.values()].includes('name')));
  return { columns, people };
}

/** A day that lost its format is the number Excel keeps it as. */
const birthdayText = (value: string) => /^\d{1,5}(?:\.0+)?$/.test(value) ? excelDay(Number(value)) : value;

/** Blanks in a row as one: a pattern that splits at them would read a run of thousands again from every place in it. */
const thin = (text: string) => text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n[\n ]*/g, '\n');
/** One cell may hold several numbers: "010-0000-1234 / 02-000-0000", or Google's " ::: ". */
const several = (value: string) => value.split(/\s*(?::::|[\n;|]|\/(?=\s*[+(0-9])|,(?=\s*[+(0-9]{2}))\s*/).map(part => part.trim()).filter(Boolean);

function personOf(row: string[], columns: FileColumn[], labels: Map<string, number>, headers: string[], ownName: boolean): FilePerson {
  const data: PersonData = {}; const name: { family?: string; given?: string } = {}; const job: PersonJob = {};
  const phones: PersonPhone[] = []; const emails: PersonPlace[] = []; const addresses: PersonPlace[] = []; const urls: PersonPlace[] = [];
  const extras: PersonExtra[] = []; const notes: string[] = []; const groups: string[] = [];
  for (const { index, field, header } of columns) {
    const written = (row[index] ?? '').trim();
    if (!written || field === 'skip') continue;
    const value = field === 'note' ? written : thin(written);
    const google = numbered(headers[index] ?? '');
    const label = google ? (row[labels.get(google.key) ?? -1] ?? '').replace(/^\*\s*/, '').trim() : '';
    const places = (separator: RegExp) => value.split(separator).filter(Boolean).map(part => {
      const { type, label: own } = placeTypeOf([label || header]);
      return { value: part, type, ...(label && own ? { label: own } : {}) };
    });
    switch (field) {
      case 'name': data.name ||= value; break;
      case 'family': case 'given': name[field] ||= value; break;
      case 'nickname': data.nickname ||= value; break;
      case 'company': case 'department': case 'title': job[field] ||= value; break;
      case 'mobile': case 'work_phone': case 'home_phone': case 'main_phone': case 'fax': {
        const type = ({ mobile: 'mobile', work_phone: 'work', home_phone: 'home', main_phone: 'main', fax: 'work_fax' } as const)[field];
        phones.push(...several(value).map(part => ({ value: part, type }))); break;
      }
      case 'phone': phones.push(...several(value).map(part => ({ value: part, ...(label ? phoneTypeOf([label]) : { type: 'other' as const }) }))); break;
      case 'email': emails.push(...places(/(?:\s*:::\s*|[\s,;]+)/)); break;
      case 'address': addresses.push(...places(/\s*:::\s*/)); break;
      case 'url': urls.push(...places(/(?:\s*:::\s*|\s+)/)); break;
      case 'birthday': data.birthday ||= birthdayText(value); break;
      case 'note': notes.push(value); break;
      case 'group': groups.push(...value.split(/\s*(?::::|[,;\n])\s*/).filter(part => part && !/^\* ?(?:mycontacts|starred)$/i.test(part)).map(part => part.replace(/^\*\s*/, ''))); break;
      case 'extra': extras.push({ label: label || header, value }); break;
    }
  }
  // Both parts say how the name is put together; a column with the whole name may have them in another order. What the owner named stays.
  const both = !ownName && name.family && name.given;
  if (both || (!data.name && (name.family || name.given))) data.name = fullName(name);
  Object.assign(data, { phones, emails, addresses, urls, extras, note: notes.join('\n\n'), groups, jobs: [job] });
  return { uid: '', backup: false, data };
}

/** The rows of the sheet that knows most about people; of several, the first. */
export function readWorkbook(bytes: Buffer): string[][] {
  const sheets = readXlsx(bytes).filter(sheet => sheet.rows.some(row => row.some(cell => cell.trim())));
  if (!sheets.length) throw new XlsxReadError('empty');
  const known = (rows: string[][]) => Math.max(0, ...rows.slice(0, 15).map(row => row.filter(cell => numbered(cell) ?? fieldOf(cell)).length));
  return sheets.map(sheet => sheet.rows).sort((a, b) => known(b) - known(a))[0].filter(row => row.some(cell => cell.trim()));
}
