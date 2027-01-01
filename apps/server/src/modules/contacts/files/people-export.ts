import { buildXlsx, type XlsxCell } from '../../../common/xlsx';
import type { PhoneType } from '../contact-types';
import type { VcardPerson } from './vcard';

const WORDS = {
  ko: { sheet: '연락처', name: '이름', nickname: '별명', company: '회사', department: '부서', title: '직함', mobile: '휴대전화', work: '회사전화', home: '집전화', main: '대표번호', fax: '팩스', other: '다른 전화', email: '메일', address: '주소', birthday: '생일', url: '웹사이트', group: '태그', note: '메모', favorite: '즐겨찾기', source: '출처', lunar: ' (음력)', leap: ' (음력 윤달)' },
  en: { sheet: 'Contacts', name: 'Name', nickname: 'Nickname', company: 'Company', department: 'Department', title: 'Title', mobile: 'Mobile', work: 'Work phone', home: 'Home phone', main: 'Main phone', fax: 'Fax', other: 'Other phone', email: 'Email', address: 'Address', birthday: 'Birthday', url: 'Website', group: 'Tags', note: 'Notes', favorite: 'Favorite', source: 'Source', lunar: ' (lunar)', leap: ' (lunar leap month)' },
  ja: { sheet: '連絡先', name: '氏名', nickname: 'ニックネーム', company: '会社名', department: '部署', title: '役職', mobile: '携帯電話', work: '勤務先電話', home: '自宅電話', main: '代表電話', fax: 'FAX', other: 'その他の電話', email: 'メール', address: '住所', birthday: '誕生日', url: 'ウェブサイト', group: 'タグ', note: 'メモ', favorite: 'お気に入り', source: '出所', lunar: '（旧暦）', leap: '（旧暦・閏月）' },
  zh: { sheet: '联系人', name: '姓名', nickname: '昵称', company: '公司', department: '部门', title: '职位', mobile: '手机', work: '工作电话', home: '家庭电话', main: '总机', fax: '传真', other: '其他电话', email: '邮箱', address: '地址', birthday: '生日', url: '网站', group: '标签', note: '备注', favorite: '收藏', source: '来源', lunar: '（农历）', leap: '（农历闰月）' },
};
export type ExportLocale = keyof typeof WORDS;
export const exportLocale = (asked: unknown): ExportLocale => typeof asked === 'string' && Object.hasOwn(WORDS, asked) ? asked as ExportLocale : 'en';

const COLUMN: Record<PhoneType, 'mobile' | 'work' | 'home' | 'main' | 'fax' | 'other'> = { mobile: 'mobile', work: 'work', home: 'home', main: 'main', work_fax: 'fax', home_fax: 'fax', pager: 'other', other: 'other' };

/** A table for people, one row each. Somebody with three numbers of a kind makes three columns of it. */
export function peopleXlsx(people: (VcardPerson & { sources: string[] })[], locale: ExportLocale): Buffer {
  const words = WORDS[locale];
  type Key = Exclude<keyof typeof words, 'sheet' | 'lunar' | 'leap'>;
  const order: Key[] = ['name', 'nickname', 'company', 'department', 'title', 'mobile', 'work', 'home', 'main', 'other', 'fax', 'email', 'address', 'birthday', 'url', 'group', 'note', 'favorite', 'source'];
  // The word behind a day by the moon is one that cleanBirthday reads back.
  const born = (value: string) => { const [, calendar, day] = /^(lunar(?:-leap)?) (.*)$/.exec(value) ?? []; return day ? day + (calendar === 'lunar' ? words.lunar : words.leap) : value; };
  const rows = people.map(({ data, memo, tags, favorite, sources }) => {
    const phones = (column: string) => (data.phones ?? []).filter(phone => COLUMN[phone.type] === column).map(phone => phone.value);
    const [job] = data.jobs ?? [];
    const cells: Partial<Record<Key, string[]>> = {
      name: [data.name ?? ''], nickname: [data.nickname ?? ''], company: [job?.company ?? ''], department: [job?.department ?? ''], title: [job?.title ?? ''],
      mobile: phones('mobile'), work: phones('work'), home: phones('home'), main: phones('main'), other: phones('other'), fax: phones('fax'),
      email: (data.emails ?? []).map(mail => mail.value), address: (data.addresses ?? []).map(address => address.value), birthday: [born(data.birthday ?? '')],
      url: (data.urls ?? []).map(url => url.value), group: [[...tags, ...data.groups ?? []].join(', ')], note: [[memo, data.note].filter(Boolean).join('\n\n')],
      favorite: [favorite ? '★' : ''], source: [sources.join(', ')],
    };
    return cells;
  });
  const widths = order.map(key => ({ key, width: Math.max(key === 'name' ? 1 : 0, ...rows.map(row => (row[key] ?? []).filter(Boolean).length)) })).filter(column => column.width);
  const table: XlsxCell[][] = [
    widths.flatMap(({ key, width }) => Array.from({ length: width }, (_, at) => at ? `${words[key]} ${at + 1}` : words[key])),
    ...rows.map(row => widths.flatMap(({ key, width }) => Array.from({ length: width }, (_, at) => row[key]?.[at] ?? ''))),
  ];
  return buildXlsx([{ name: words.sheet, rows: table, text: true }]);
}
