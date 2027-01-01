import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Logger } from '@nestjs/common';
import iconv from 'iconv-lite';

// docs/contacts.md — address books as phones, Google, Remember and Excel write them, and AWB's own backup. Everybody is made up.

const { readPeopleFile } = await import('../dist/modules/contacts/files/people-file.js');
const { readApart } = await import('../dist/modules/contacts/files/read-apart.js');
const { writeVcard } = await import('../dist/modules/contacts/files/vcard.js');
const { peopleXlsx, exportLocale } = await import('../dist/modules/contacts/files/people-export.js');
const { buildXlsx, zip } = await import('../dist/common/xlsx.js');
const { readXlsx } = await import('../dist/common/xlsx-read.js');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
const quoted = (text, bytes = Buffer.from(text)) => [...bytes].map(byte => '=' + byte.toString(16).toUpperCase().padStart(2, '0')).join('');
const card = lines => Buffer.from(['BEGIN:VCARD', ...lines, 'END:VCARD', ''].join('\r\n'));
const read = (bytes, chosen) => readPeopleFile(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes), chosen);
const only = bytes => { const { people } = read(bytes); assert.equal(people.length, 1); return people[0]; };
const fields = file => Object.fromEntries(file.columns.map(column => [column.header, column.field]));

describe('Contacts: files', () => {
  test('vCard 2.1 of an old Android phone: quoted-printable, broken lines, CP949 and a picture', () => {
    const person = only(card([
      'VERSION:2.1', `N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:${quoted('이')};${quoted('수아')};;;`, `FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:${quoted('이수아')}`,
      'TEL;CELL;PREF:010-0000-1234', 'TEL;WORK;FAX:02-000-0000', 'EMAIL;HOME:sua@example.com', `ORG;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:${quoted('가람; 상사')};${quoted('영업부')}`,
      `NOTE;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:${quoted('첫째 줄')}=0D=0A=`, quoted('둘째 줄'), 'X-ANDROID-CUSTOM:vnd.android.cursor.item/contact_event;1990-01-02;3;;;;;;;;;;;;;',
      `PHOTO;ENCODING=BASE64;JPEG:${JPEG.toString('base64').slice(0, 8)}`, ` ${JPEG.toString('base64').slice(8)}`, '',
    ]));
    assert.deepEqual(person.data, {
      name: '이수아', phones: [{ value: '010-0000-1234', type: 'mobile' }, { value: '02-000-0000', type: 'work_fax' }], emails: [{ value: 'sua@example.com', type: 'home' }],
      jobs: [{ company: '가람; 상사', department: '영업부' }], birthday: '1990-01-02', note: '첫째 줄\n둘째 줄',
    });
    assert.ok(person.photo.bytes.equals(JPEG));
    const cp949 = only(card(['VERSION:2.1', `N;CHARSET=EUC-KR;ENCODING=QUOTED-PRINTABLE:${quoted('', iconv.encode('김뷁', 'cp949'))}`, 'TEL;CELL:010-0000-5678']));
    assert.equal(cp949.data.name, '김뷁', 'a syllable the small EUC-KR does not have');
  });

  test('vCard 2.1 of a Galaxy: labels the owner made up, relations and days by number, and the number to call first', () => {
    const coded = 'CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE', own = text => `X-CUSTOM(${coded.replace(';', ',')},${text})`, long = quoted('고객 상담: 아침, 저녁; (주)');
    const { data } = only(card([
      'VERSION:2.1', `N;${coded}:;${quoted('김도현')};;;`, 'TEL;CELL:010-0000-1234', `TEL;${own(quoted('작업실'))}:070-0000-0000`, `TEL;${own(quoted('사무실'))}:02-000-0000`,
      `TEL;${own(`${long.slice(0, 69)}=`)}`.slice(0, -1), `${long.slice(69)}):02-0000-5678`, 'TEL;X-Assistant:02-0000-9999', 'TEL;CELL;PREF:010-0000-5678', 'EMAIL;PREF;X-CUSTOM(Customer service):help@example.com', 'X-SIP:sip@example.com',
      'X-ANDROID-CUSTOM:vnd.android.cursor.item/contact_event;2001-05-06;1;;;;;;;;;;;;;', `X-ANDROID-CUSTOM;${coded}:vnd.android.cursor.item/contact_event;2002-05-06;0;${quoted('입사')};;;;;;;;;;;;`,
      `X-ANDROID-CUSTOM;${coded}:vnd.android.cursor.item/relation;${quoted('이수아')};14;;;;;;;;;;;;;`, `X-ANDROID-CUSTOM;${coded}:vnd.android.cursor.item/relation;${quoted('김민준')};3;;;;;;;;;;;;;`,
      `X-ANDROID-CUSTOM;${coded}:vnd.android.cursor.item/relation;${quoted('박지훈')};0;${quoted('처남')};;;;;;;;;;;;`,
    ]));
    assert.deepEqual(data.phones, [
      { value: '010-0000-5678', type: 'mobile' }, { value: '010-0000-1234', type: 'mobile' }, { value: '070-0000-0000', type: 'other', label: '작업실' }, { value: '02-000-0000', type: 'work' },
      { value: '02-0000-5678', type: 'other', label: '고객 상담: 아침, 저녁; (주)' }, { value: '02-0000-9999', type: 'other', label: 'Assistant' },
    ]);
    assert.deepEqual([data.name, data.emails], ['김도현', [{ value: 'help@example.com', type: 'other', label: 'Customer service' }]]);
    assert.deepEqual(data.extras.map(({ label, value }) => `${label} ${value}`), ['sip sip@example.com', 'Anniversary 2001-05-06', '입사 2002-05-06', 'Spouse 이수아', 'Child 김민준', '처남 박지훈']);
  });

  test('vCard 3.0 of an iPhone: labels of its own, folded lines, a birthday without a year', () => {
    const person = only(card([
      'VERSION:3.0', 'PRODID:-//Apple Inc.//iOS 20.0//EN', 'N:박;지훈;;;', 'FN:지훈 박', 'item1.TEL;type=pref:+82 10-0000-5678', 'item1.X-ABLabel:_$!<Mobile>!$_', 'item2.TEL:070-0000-0000', 'item2.X-ABLabel:작업실',
      'EMAIL;type=INTERNET;type=WORK:jihoon@exa', ' mple.com', 'item3.ADR;type=HOME;type=pref:;;가람로 12\\n3층;서울시;;00000;대한민국', 'BDAY;X-APPLE-OMIT-YEAR=1604:1604-03-04', 'NOTE:쉼표\\, 세미콜론\\; 줄\\n둘', 'UID:abc-1',
      'item4.X-ABDATE:2020-05-06', 'item4.X-ABLabel:_$!<Anniversary>!$_',
    ]));
    assert.deepEqual([person.uid, person.backup, person.data], ['abc-1', false, {
      name: '박지훈', phones: [{ value: '+82 10-0000-5678', type: 'mobile' }, { value: '070-0000-0000', type: 'other', label: '작업실' }], emails: [{ value: 'jihoon@example.com', type: 'work' }],
      addresses: [{ value: '(00000) 서울시 가람로 12 3층', type: 'home' }], birthday: '--03-04', extras: [{ label: 'Anniversary', value: '2020-05-06' }], note: '쉼표, 세미콜론; 줄\n둘',
    }]);
  });

  test('vCard 4.0, several cards, one in another, empty ones, and a picture that is only an address', () => {
    const file = read(Buffer.concat([
      card(['VERSION:4.0', 'FN:John Kim', 'N:Kim;John;;Dr.;', 'TEL;VALUE=uri;TYPE="voice,cell":tel:+1-415-555-0100', 'EMAIL:john@example.com', 'ORG:Example Inc.;R&D', 'TITLE:CTO', `PHOTO:data:image/jpeg;base64,${JPEG.toString('base64')}`, 'BDAY:--0203', 'RELATED;TYPE=spouse;VALUE=text:Jane']),
      card(['VERSION:4.0', 'FN:', 'NOTE:nobody']), card(['VERSION:3.0', 'FN:010-0000-4444', 'TEL:010-0000-4444', 'PHOTO;VALUE=uri:https://example.com/photo.jpg', 'AGENT:', 'BEGIN:VCARD', 'FN:Assistant', 'TEL:010-0000-9999', 'END:VCARD']),
    ]));
    assert.deepEqual([file.format, file.people.length, file.empty], ['vcf', 2, 1]);
    const [john, number] = file.people;
    assert.deepEqual([john.data.name, john.data.phones, john.data.jobs, john.data.birthday, john.data.extras, john.photo.bytes.length], ['John Kim', [{ value: '+1-415-555-0100', type: 'mobile' }], [{ company: 'Example Inc.', department: 'R&D', title: 'CTO' }], '--02-03', [{ label: 'Spouse', value: 'Jane' }], JPEG.length]);
    assert.deepEqual([number.data, number.photo], [{ phones: [{ value: '010-0000-4444', type: 'other' }] }, undefined], 'a number in place of a name is no name; the server fetches no picture');
  });

  test('tables: Korean Excel text, Google\'s columns, titles above, other separators, no headers at all', () => {
    const korean = read(iconv.encode('이름,회사명,부서,직책,휴대폰,회사전화,이메일,메모,명함 등록일\r\n이수아,(주)가람상사,영업부,부장,010-0000-1234,02-000-0000,sua@example.com,"쉼표, ""따옴표""",2026-01-02\r\n김뷁,나무전자,,과장,1000005678,,,,\r\n', 'cp949'));
    assert.deepEqual([korean.format, korean.people.map(person => person.data)], ['csv', [
      { name: '이수아', phones: [{ value: '010-0000-1234', type: 'mobile' }, { value: '02-000-0000', type: 'work' }], emails: [{ value: 'sua@example.com', type: 'other' }], jobs: [{ company: '(주)가람상사', department: '영업부', title: '부장' }], note: '쉼표, "따옴표"' },
      { name: '김뷁', phones: [{ value: '1000005678', type: 'mobile' }], jobs: [{ company: '나무전자', title: '과장' }] },
    ]]);
    assert.equal(fields(korean)['명함 등록일'], 'skip');

    const google = only('First Name,Middle Name,Last Name,Organization Name,Organization Title,Birthday,Notes,Labels,E-mail 1 - Label,E-mail 1 - Value,Phone 1 - Label,Phone 1 - Value,Phone 2 - Label,Phone 2 - Value,Address 1 - Label,Address 1 - Formatted\n수아,,이,가람상사,부장,1990-01-02,메모,* myContacts ::: 거래처,* Work,sua@example.com,Mobile,010-0000-1234 ::: 010-0000-9999,작업실,02-000-0000,Home,"서울 가람로 12\n3층"\n');
    assert.deepEqual(google.data, {
      name: '이수아', phones: [{ value: '010-0000-1234', type: 'mobile' }, { value: '010-0000-9999', type: 'mobile' }, { value: '02-000-0000', type: 'other', label: '작업실' }], emails: [{ value: 'sua@example.com', type: 'work' }],
      jobs: [{ company: '가람상사', title: '부장' }], addresses: [{ value: '서울 가람로 12\n3층', type: 'home' }], birthday: '1990-01-02', note: '메모', groups: ['거래처'],
    });

    assert.deepEqual(only('연락처 목록;;\n2026-12-31;;\n성명;연락처;비고\n박지훈;010-0000-5678 / 02-000-0000;친구\n;;\n').data, { name: '박지훈', phones: [{ value: '010-0000-5678', type: 'other' }, { value: '02-000-0000', type: 'other' }], note: '친구' });
    assert.deepEqual(read('박지훈,가람상사,010-0000-5678,j@example.com\n이수아,나무전자,010-0000-1234,s@example.com\n').people.map(person => [person.data.name, person.data.phones[0].type, person.data.emails.length]), [['박지훈', 'mobile', 1], ['이수아', 'mobile', 1]]);
    assert.equal(only(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('이름\t휴대폰\r\n이수아\t010-0000-1234\r\n', 'utf16le')])).data.name, '이수아');
  });

  test('columns nobody knows are shown with an example, and the owner says what they are', () => {
    const text = '가칭,소속처,연락 가능한 번호\n이수아,가람상사,010-0000-1234\n';
    const before = read(text);
    assert.deepEqual(before.columns.map(({ header, sample, known }) => [header, sample, known]), [['가칭', '이수아', false], ['소속처', '가람상사', false], ['연락 가능한 번호', '010-0000-1234', false]]);
    assert.equal(before.columns[1].field, 'skip');
    assert.deepEqual(read(text, new Map([[0, 'name'], [1, 'company'], [2, 'mobile']])).people[0].data, { name: '이수아', phones: [{ value: '010-0000-1234', type: 'mobile' }], jobs: [{ company: '가람상사' }] });
  });

  test('a column is guessed by what stands in it only where no header says it, and never over one that does', () => {
    const named = text => read(text).columns.map(({ header, field, known }) => `${header}: ${field}${known ? '' : '?'}`).join(', ');
    // Short Korean words look like names. Here they say where somebody was met.
    for (const text of ['이름,휴대폰,어디서\n이수아,010-0000-1234,전시회\n', '어디서,이름,휴대폰\n전시회,이수아,010-0000-1234\n']) {
      assert.equal(only(text).data.name, '이수아');
      assert.equal(fields(read(text))['어디서'], 'skip');
    }
    // "번호" counts the rows, or it is the phone number.
    assert.equal(named('번호,이름,전화\n1,이수아,010-0000-1234\n'), '번호: skip, 이름: name, 전화: phone');
    assert.equal(named('이름,번호\n이수아,010-0000-1234\n'), '이름: name, 번호: mobile?');
    // Made of the same signs as a phone number, and none.
    assert.equal(named('이름,만난 날,교환일,입사,사번,사업자번호,콜센터,누리집\n이수아,2024-01-02,2024. 3. 4.,20240304,30012345,123-45-67890,15880000,https://example.com\n'),
      '이름: name, 만난 날: skip?, 교환일: skip?, 입사: skip?, 사번: skip?, 사업자번호: skip?, 콜센터: phone?, 누리집: url?');
  });

  test('of two columns for one thing the owner\'s word counts first, then the first that is filled', () => {
    const name = (text, ...chosen) => read(text, new Map(chosen)).people.map(({ data }) => data.name);
    assert.deepEqual(name('성,이름,휴대폰\n이,수아,010-0000-1234\n'), ['이수아']);
    assert.deepEqual(name('표시이름,성,이름,휴대폰\n이수아 부장,이,수아,010-0000-1234\n박지훈,,,010-0000-5678\n'), ['이수아', '박지훈']);
    assert.deepEqual(name('성명,성,휴대폰\n이수아,이,010-0000-1234\n'), ['이수아']);
    assert.deepEqual(name('Name,Given Name,Family Name,Phone 1 - Value\n수아 이,수아,이,010-0000-1234\nMaria Santos,Maria,Santos,010-0000-5678\n'), ['이수아', 'Maria Santos']);
    assert.deepEqual(name('이름,성명,휴대폰\n이수아,,010-0000-1234\n,박지훈,010-0000-5678\n'), ['이수아', '박지훈']);
    assert.deepEqual(name('성,이름,불리는 이름,휴대폰\n이,수아,수아 누나,010-0000-1234\n', [2, 'name']), ['수아 누나']);
    assert.deepEqual(read('이름,회사,지점,휴대폰\n이수아,가람상사,가람상사 부산,010-0000-1234\n', new Map([[2, 'company']])).people[0].data.jobs, [{ company: '가람상사 부산' }]);
  });

  test('Excel: the sheet with the people, days, and numbers that lost their leading zero', () => {
    const file = read(buildXlsx([{ name: '안내', rows: [['명함 내보내기'], ['2026-12-31']] }, { name: '명함', rows: [['이름', '회사', '휴대폰', '생년월일'], ['이수아', '가람상사', 1000001234, 32875], ['박지훈', '', '010-0000-5678', '1991.02.03']] }]));
    assert.deepEqual([file.format, file.people.map(person => person.data)], ['xlsx', [
      { name: '이수아', phones: [{ value: '1000001234', type: 'mobile' }], jobs: [{ company: '가람상사' }], birthday: '1990-01-02' }, { name: '박지훈', phones: [{ value: '010-0000-5678', type: 'mobile' }], birthday: '1991-02-03' },
    ]]);
    assert.equal(file.columns.find(column => column.field === 'birthday').sample, '1990-01-02');
  });

  test('files that are none are refused with a reason, and a bomb does not unpack', () => {
    const refused = (bytes, reason) => assert.throws(() => read(bytes), error => error.getStatus() < 500 && error.message === reason, reason);
    refused(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4]), 'contact_file_old_excel');
    refused(Buffer.from('PK\u0003\u0004 no zip'), 'contact_file_unreadable');
    refused(zip([{ name: 'xl/workbook.xml', data: Buffer.from('<!DOCTYPE x [<!ENTITY a "a">]><workbook/>') }]), 'contact_file_unreadable');
    refused(zip([{ name: 'xl/workbook.xml', data: Buffer.alloc(210 * 1024 * 1024, 32) }]), 'contact_file_unreadable');
    refused('hello', 'contact_file_nobody');
    refused(JPEG, 'contact_file_nobody');
    refused(Buffer.from('x,010-0000-0000\n'.repeat(20_001)), 'contact_file_too_many');
  });

  const person = {
    id: '11111111-2222-4333-8444-555555555555', memo: '길게 적은 메모, 쉼표; 세미콜론\n둘째 줄 \\ '.repeat(4).trim(), tags: ['거래처', 'VIP'], favorite: true, sources: ['google'], photo: { mime: 'image/jpeg', data: JPEG.toString('base64') },
    data: {
      name: '이수아 회계사', nickname: '수아', phones: [{ value: '010-0000-1234', type: 'mobile' }, { value: '02-000-0000', type: 'other', label: '작업실' }, { value: '02-000-0001', type: 'home_fax' }], emails: [{ value: 'sua@example.com', type: 'work' }],
      jobs: [{ company: '가람상사', department: '영업부', title: '부장' }, { company: '나무전자' }], addresses: [{ value: '(00000) 서울시 가람로 12', type: 'work' }], urls: [{ value: 'https://example.com', type: 'other' }], birthday: '--03-04',
      extras: [{ label: 'Anniversary', value: '2020-01-01' }], note: '원본의 글', groups: ['Friends'],
    },
  };

  test('a broken file full of blanks or dots is read as fast as any other, and says the same', () => {
    const blanks = ' '.repeat(60_000);
    const begun = performance.now();
    const [person] = read(`이름,휴대폰,주소,그룹,메일,메모,적요\n김도현,010-0000-1234${blanks}/ 010-0000-5678,서울시${blanks}가람로,거래처${blanks};${blanks}영업,a@example.com${blanks}b@example.com,앞${blanks}뒤,a@${'.'.repeat(60_000)} x`).people;
    const { data } = only(card(['FN:이수아', `ADR:;;가람로${blanks}12${blanks}\\n${blanks}3층;서울시;;;`, `TEL:010-0000-1234${blanks}`]));
    const took = performance.now() - begun;
    assert.deepEqual([person.data.phones.map(phone => phone.value), person.data.addresses[0].value, person.data.groups, person.data.emails.map(mail => mail.value)],
      [['010-0000-1234', '010-0000-5678'], '서울시 가람로', ['거래처', '영업'], ['a@example.com', 'b@example.com']]);
    assert.equal(person.data.note.length, 20_000, 'a note keeps its blanks, as far as it may go');
    assert.deepEqual([data.addresses[0].value, data.phones[0].value], ['서울시 가람로 12 3층', '010-0000-1234']);
    assert.ok(took < 2000, `${Math.round(took)} ms`);
  });

  test('thousands of columns, a cell of many megabytes, and a name as long as a book take no time', () => {
    const begun = performance.now();
    const wide = read(`이름,휴대폰${',x'.repeat(8000)}\n이수아,010-0000-1234${',y'.repeat(8000)}\n${'이수아,010-0000-1234\n'.repeat(10_000)}`);
    const long = read(`이름,휴대폰,메모\n이수아,010-0000-1234,"${'""'.repeat(2_000_000)}"\n`);
    const book = read(card([`FN:${'가 '.repeat(100_000)}`, ...Array.from({ length: 1000 }, (_, n) => `TEL:010-0000-${String(n).padStart(4, '0')}`)]));
    const took = performance.now() - begun;
    assert.deepEqual([wide.people.length, wide.columns.length, wide.people[0].data.name], [10_001, 200, '이수아'], 'no address book has more than 200 columns');
    assert.deepEqual([long.people[0].data.note.length, book.people[0].data.name.length, book.people[0].data.phones.length], [20_000, 200, 50]);
    assert.ok(took < 2000, `${Math.round(took)} ms`);
  });

  test('a file is read in a thread of its own: one that fills the memory or takes too long ends only that thread', async context => {
    const warnings = [];
    context.mock.method(Logger.prototype, 'warn', text => warnings.push(text));
    const [sua] = (await readApart(card(['FN:이수아', 'TEL;TYPE=CELL:010-0000-1234', `PHOTO;ENCODING=b;TYPE=JPEG:${JPEG.toString('base64')}`]))).people;
    assert.deepEqual([sua.data, JPEG.equals(sua.photo.bytes)], [{ name: '이수아', phones: [{ value: '010-0000-1234', type: 'mobile' }] }, true]);
    assert.equal((await readApart(Buffer.from('가칭,번호\n이수아,010-0000-1234\n'), new Map([[0, 'name']]))).people[0].data.name, '이수아');
    const refused = (reading, reason) => assert.rejects(reading, error => error.getStatus() === 400 && error.message === reason, reason);
    await refused(readApart(Buffer.from('hello')), 'contact_file_nobody');

    const part = (name, text) => ({ name, data: Buffer.from(text) });
    const bomb = zip([
      part('xl/workbook.xml', '<workbook xmlns:r="r"><sheets><sheet name="a" sheetId="1" r:id="rId1"/></sheets></workbook>'), part('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
      part('xl/worksheets/sheet1.xml', `<worksheet><sheetData><row>${'<c/>'.repeat(5_000_000)}</row></sheetData></worksheet>`),
    ]);
    assert.ok(bomb.length < 100_000, `${bomb.length} bytes`);
    let [longest, last] = [0, performance.now()];
    const beat = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 20);
    await refused(readApart(bomb, undefined, { heapMb: 64, ms: 60_000 }), 'contact_file_unreadable');
    clearInterval(beat);
    assert.ok(longest < 1000, `everybody else waited ${Math.round(longest)} ms`);
    await refused(readApart(card(['FN:이수아']), undefined, { heapMb: 64, ms: 1 }), 'contact_file_unreadable');
    assert.deepEqual(warnings, ['contacts file not read: ERR_WORKER_OUT_OF_MEMORY', 'contacts file not read: time'], 'the log says why, and nothing of the file');
    assert.equal((await readApart(card(['FN:이수아']))).people.length, 1, 'the next file is read as ever');
  });

  test('AWB\'s own vCard comes back whole, and other programs can read it', () => {
    const text = writeVcard(person);
    for (const line of text.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, 'lines are folded at 75 bytes');
    const back = only(text);
    assert.deepEqual([back.uid, back.backup, back.data, back.own], [person.id, true, person.data, { memo: person.memo, tags: person.tags, favorite: true }]);
    assert.ok(back.photo.bytes.equals(JPEG));
    for (const line of ['N:;이수아 회계사;;;', 'CATEGORIES:거래처,VIP,Friends', 'TITLE:부장']) assert.ok(text.includes(`\r\n${line}\r\n`), line);

    // A birthday by the moon is the day itself for other programs, and when they were in touch is for AWB alone.
    const next = { on: '2027-01-09', reason: '분기 안부, 가격; 견적', repeat: 'quarter', from: '2026-10-09' };
    const logs = [{ day: '2026-12-28', kind: 'meet', note: '연말 인사\n둘째 줄; 셋째' }, { day: '2026-11-01', kind: 'contact', note: '' }];
    for (const [birthday, bday] of [['lunar 1990-08-15', 'BDAY:1990-10-03'], ['lunar-leap 1990-05-12', 'BDAY:1990-07-04'], ['lunar --08-15', null]]) {
      const moon = writeVcard({ ...person, next, logs, data: { ...person.data, birthday } });
      assert.deepEqual([moon.match(/BDAY:.*(?=\r)/)?.[0] ?? null, only(moon).data.birthday, only(moon).own.next, only(moon).own.logs], [bday, birthday, next, logs]);
    }
    const odd = only(card(['FN:이수아', 'X-AWB-CONTACT:x', 'X-AWB-NEXT:soon;month;;', 'X-AWB-MET:2026-13-01;meet;x', 'X-AWB-MET:2026-12-01;dream;꿈']));
    assert.deepEqual(odd.own, { logs: [{ day: '2026-12-01', kind: 'other', note: '꿈' }] }, 'what is no day is left out');
  });

  test('AWB\'s own table: nothing in it is a formula, and it can be read back', () => {
    const evil = { ...person, favorite: false, memo: '', tags: [], data: { name: '=1+1', phones: [{ value: '+82 10-0000-1234', type: 'mobile' }, { value: '010-0000-0001', type: 'mobile' }], jobs: [{ company: '@SUM(A1)' }], note: '-2+3' } };
    for (const locale of ['ko', 'en', 'ja', 'zh']) {
      const bytes = peopleXlsx([person, evil], exportLocale(locale));
      const [sheet] = readXlsx(bytes);
      assert.equal(sheet.rows.length, 3);
      const { people, columns } = read(bytes);
      assert.ok(columns.every(column => column.known), `${locale}: ${columns.filter(column => !column.known).map(column => column.header)}`);
      for (const birthday of ['lunar 1990-08-15', 'lunar-leap --05-12']) assert.equal(read(peopleXlsx([{ ...person, data: { ...person.data, birthday } }], exportLocale(locale))).people[0].data.birthday, birthday, locale);
      assert.deepEqual([people[0].data.name, people[0].data.birthday, people[0].data.jobs[0].title, people[1].data.name, people[1].data.phones.map(phone => phone.value)], ['이수아 회계사', '--03-04', '부장', '=1+1', ['+82 10-0000-1234', '010-0000-0001']]);
    }
    assert.equal(exportLocale('constructor'), 'en');
  });
});
