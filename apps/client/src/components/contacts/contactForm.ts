import type { CardReading, Contact, ContactChanges, PhoneType, PlaceType } from './contactsApi';

/** A line of the form. `key` is the value it was before; empty for a new line. `check`: to be compared with the card it was read from. */
export interface FormValue { id: number; key: string; value: string; type: string; label: string; check?: boolean }
export interface FormJob { id: number; key: string; company: string; department: string; title: string; check?: boolean }
export interface ContactFormValues {
  name: string; checkName?: boolean; nickname: string; birthday: string; calendar: BirthdayCalendar; memo: string; tags: string[];
  phones: FormValue[]; emails: FormValue[]; addresses: FormValue[]; urls: FormValue[]; jobs: FormJob[];
}
const LISTS = ['phones', 'emails', 'addresses', 'urls'] as const;
export type FormList = typeof LISTS[number];
/** A birthday by the moon; `lunar-leap` is the second of two months with one number. */
export const CALENDARS = ['solar', 'lunar', 'lunar-leap'] as const;
export type BirthdayCalendar = typeof CALENDARS[number];
const FIRST_TYPE: Record<FormList, string> = { phones: 'mobile', emails: 'other', addresses: 'other', urls: 'other' };

let ids = 0;
export const newValue = (list: FormList): FormValue => ({ id: ++ids, key: '', value: '', type: FIRST_TYPE[list], label: '' });
export const newJob = (): FormJob => ({ id: ++ids, key: '', company: '', department: '', title: '' });

/** What is known of a person as lines to edit. The usual fields have an empty line, so that they can be filled in at once. */
export function formOf(person: Contact | null): ContactFormValues {
  const view = person?.view;
  const lines = (list: FormList, atLeastOne: boolean): FormValue[] => {
    const known = (view?.[list] ?? []).map(({ key, value, type, label = '' }) => ({ id: ++ids, key, value, type, label }));
    return known.length || !atLeastOne ? known : [newValue(list)];
  };
  const jobs = (view?.jobs ?? []).map(({ key, company, department, title }) => ({ id: ++ids, key, company, department, title }));
  const [, calendar = 'solar', birthday = ''] = /^(?:(lunar(?:-leap)?) )?(?:--)?(.*)$/.exec(view?.birthday?.value ?? '') ?? [];
  return {
    name: view?.name ?? '', nickname: view?.nicknames[0]?.value ?? '', birthday, calendar: calendar as BirthdayCalendar, memo: '', tags: [],
    phones: lines('phones', true), emails: lines('emails', true), addresses: lines('addresses', false), urls: lines('urls', false), jobs: jobs.length ? jobs : [newJob()],
  };
}

/** The form as a business card fills it in. What was written besides stays. */
export function formOfCard({ name, jobs, ...card }: CardReading, form: ContactFormValues): ContactFormValues {
  const lines = (list: FormList): FormValue[] => card[list].map(({ value, type, unsure }) => ({ ...newValue(list), value, type, check: unsure }));
  const [phones, emails] = [lines('phones'), lines('emails')];
  return {
    ...form, name: name.value, checkName: name.unsure, addresses: lines('addresses'), urls: lines('urls'),
    phones: phones.length ? phones : [newValue('phones')], emails: emails.length ? emails : [newValue('emails')],
    jobs: jobs.length ? jobs.map(({ company = '', department = '', title = '', unsure }) => ({ ...newJob(), company, department, title, check: unsure })) : [newJob()],
  };
}

/** "3-14" is a birthday without its year. */
export function typedBirthday(text: string): string {
  const day = /^(\d{1,2})\s*[-./월月\s]\s*(\d{1,2})\s*[일日.]?$/.exec(text.trim());
  return day ? `--${day[1].padStart(2, '0')}-${day[2].padStart(2, '0')}` : text.trim();
}

/** The birthday as AWB writes it. */
function birthdayOf({ birthday, calendar }: ContactFormValues): string {
  const day = typedBirthday(birthday);
  return day && calendar !== 'solar' ? `${calendar} ${day}` : day;
}

/** What has to be sent: only what differs from before, so that an import in the meantime loses nothing. */
export function changesOf(person: Contact | null, form: ContactFormValues): ContactChanges {
  const before = formOf(person);
  const changes: ContactChanges = {};
  const removed: string[] = [];
  const name = form.name.trim(), nickname = form.nickname.trim(), birthday = birthdayOf(form);
  if (name !== before.name) changes.name = name;
  if (nickname !== before.nickname) {
    changes.nickname = nickname;
    const old = person?.view.nicknames[0];
    if (old) removed.push(old.key);
  }
  if (birthday !== birthdayOf(before)) changes.birthday = birthday;

  /** The value a line had before: of two people on one card it is the number of whose it was that is corrected. */
  const inPlace = (key: string) => key ? { was: key } : {};
  const added = <T extends { key: string }>(old: T[], now: T[], same: (a: T, b: T) => boolean, filled: (item: T) => boolean): T[] => {
    const kept = new Map(now.filter(filled).map(item => [item.key, item]));
    for (const item of old) if (item.key && !(kept.has(item.key) && same(kept.get(item.key)!, item))) removed.push(item.key);
    return now.filter(item => filled(item) && !old.some(other => other.key && other.key === item.key && same(other, item)));
  };
  for (const list of LISTS) {
    const items = added(before[list], form[list], (a, b) => a.value.trim() === b.value && a.type === b.type, item => !!item.value.trim());
    if (items.length) changes[list] = items.map(({ key, value, type, label }) => ({ value: value.trim(), type: type as PhoneType & PlaceType, ...(label ? { label } : {}), ...inPlace(key) }));
  }
  const jobs = added(before.jobs, form.jobs, (a, b) => a.company.trim() === b.company && a.department.trim() === b.department && a.title.trim() === b.title, item => !!(item.company + item.department + item.title).trim());
  if (jobs.length) changes.jobs = jobs.map(({ key, company, department, title }) => ({ company: company.trim(), department: department.trim(), title: title.trim(), ...inPlace(key) }));
  if (form.memo.trim()) changes.memo = form.memo.trim();
  if (form.tags.length) changes.tags = form.tags;
  if (removed.length) changes.removed = removed;
  return changes;
}

/** Draws a picture anew: what the camera wrote into the file besides, such as the place, is not in it. Rejects when the browser cannot read it. */
async function drawn(file: Blob, paint: (image: HTMLImageElement, canvas: HTMLCanvasElement) => void): Promise<Blob> {
  const src = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = src;
    await image.decode();
    const canvas = document.createElement('canvas');
    paint(image, canvas);
    return await new Promise((resolve, reject) => canvas.toBlob(jpeg => jpeg ? resolve(jpeg) : reject(new Error('picture')), 'image/jpeg', 0.88));
  } finally {
    URL.revokeObjectURL(src);
  }
}
/** An empty picture to draw on. JPEG has no transparency; without the white it would turn black. */
function sheet(canvas: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D {
  Object.assign(canvas, { width, height });
  const draw = canvas.getContext('2d')!;
  draw.imageSmoothingQuality = 'high';
  draw.fillStyle = '#fff';
  draw.fillRect(0, 0, width, height);
  return draw;
}

const PICTURE_EDGE = 640;
/** The middle of a picture as a square, small enough to keep. */
export const squarePicture = (file: Blob): Promise<Blob> => drawn(file, (image, canvas) => {
  const side = Math.min(image.naturalWidth, image.naturalHeight), edge = Math.min(side, PICTURE_EDGE);
  sheet(canvas, edge, edge).drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, edge, edge);
});

/** The longer edge of a business card's picture: to be read, and to be kept. */
export const READ_EDGE = 2048, KEEP_EDGE = 1600;
/** All of a picture, turned by so many quarters. */
export const cardPicture = (file: Blob, turns: number, longest: number): Promise<Blob> => drawn(file, (image, canvas) => {
  const scale = Math.min(1, longest / Math.max(image.naturalWidth, image.naturalHeight));
  const [width, height] = [Math.round(image.naturalWidth * scale), Math.round(image.naturalHeight * scale)];
  const draw = turns % 2 ? sheet(canvas, height, width) : sheet(canvas, width, height);
  draw.translate(canvas.width / 2, canvas.height / 2);
  draw.rotate(turns * Math.PI / 2);
  draw.drawImage(image, -width / 2, -height / 2, width, height);
});
