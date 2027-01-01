import assert from 'node:assert/strict';
import { openContacts } from './contacts.mjs';
import { FakeGoogle, googleSteps } from './fake-google.mjs';
import { until } from './until.mjs';

const { ContactGoogleService } = await import('../../dist/modules/contacts/google/contact-google.service.js');
const { ContactGoogleWriterService } = await import('../../dist/modules/contacts/google/contact-google-writer.service.js');
const { setConfiguredPublicUrl } = await import('../../dist/common/public-url.js');

export const MINUTE = 60_000;
export const ago = minutes => new Date(Date.now() - minutes * MINUTE);
export const mobile = value => ({ value, type: 'mobile' });
/** One thing that is different at Google afterwards, as a line. */
export const line = ({ field, from, to }) => `${field}: ${[from, to].map(value => value ? [value.value, value.title].filter(Boolean).join('/') : '-').join(' → ')}`;

/** An address book at Google with nobody in it, in pages as long as the real ones. */
export const emptyGoogle = () => Object.assign(new FakeGoogle(), { pageSize: 1000 });

/** Somebody who owns contacts and lets AWB write at Google. `google` is the stand-in that answers now. */
export async function openGoogleWrites(google) {
  const lab = await openContacts();
  const { me, ds } = lab;
  setConfiguredPublicUrl(lab.base);
  const service = lab.app.get(ContactGoogleService), writer = lab.app.get(ContactGoogleWriterService);
  service.fetchImpl = (...args) => google().fetch(...args);
  writer.pace = 0;
  const steps = googleSteps(lab, google);
  const { good, connection, begin, back, settled } = steps;
  await steps.enterClient();

  const person = async (q, more = {}) => (await good(me('POST', '/search', { q, ...more }))).people[0];
  const card = async q => good(me('GET', `/${(await person(q)).id}`));
  const edit = async (q, values) => good(me('PATCH', `/${(await person(q)).id}`, values));
  const add = async values => good(me('POST', '', values), 201);
  const numbers = async q => (await card(q)).view.phones.map(phone => phone.value).sort();
  const rows = () => ds.getRepository('ContactConnection').findBy({ provider: 'google' });
  const row = async () => ds.getRepository('ContactConnection').findOneByOrFail({ provider: 'google', external_account: 'google-1' });
  const make = values => ds.getRepository('ContactConnection').createQueryBuilder().update().set(values).execute();
  const writes = async (path = '', method = 'GET', body = undefined) => good(me(method, `/connections/${(await row()).id}/writes${path}`, body));
  const status = async () => (await connection()).write;

  /** The owner lets AWB write, on Google's page. */
  const allow = async () => {
    const { url, cookie } = await begin({ write: (await row()).id });
    assert.equal((await back(google().consent(url), cookie)).headers.get('location'), '/contacts?connect=review');
    await settled();
  };
  /** Minute after minute, until nothing is left or something is in the way. */
  const quiet = async () => {
    await until(async () => {
      const all = await rows();
      if (all.some(now => now.lease_until)) return false;
      if (all.every(now => now.write_error || !now.write_next_at)) return true;
      await writer.tick();
      return false;
    });
    return status();
  };
  /** What would change, as the window has it: while Google is asked, it waits. */
  const review = async () => { let found; await until(async () => !(found = await writes('/review')).busy); return found; };
  /** Looks at what would change, and says yes. */
  const turnOn = async (more = {}) => { const { revision } = await review(); await writes('', 'PUT', { mode: 'on', revision, ...more }); return quiet(); };
  /** Changes somebody, and waits until Google has it. */
  const save = async (q, values) => { await edit(q, values); await writer.tick(); return quiet(); };

  const start = async () => { await steps.connect(); await allow(); await turnOn(); };
  const run = async () => { await writer.tick(); return quiet(); };
  const takeBack = async () => { await writes('/undo', 'POST', {}); return quiet(); };
  /** What was written, newest first, as lines. */
  const log = async () => (await writes()).writes.map(({ kind, state, steps }) => [kind, state, ...steps.map(line)]);
  /** How AWB and Google differ, as the list before the switch says it. */
  const differences = async () => { const { changes, added } = await review(); return [...changes, ...added].map(({ name, steps }) => [name, ...steps.map(line)]); };
  /** The key by which a card knows one of its values. */
  const keyOf = async (q, value) => { const { view } = await card(q); return [...view.phones, ...view.emails, ...view.urls, ...view.nicknames, ...view.jobs.map(({ key, company }) => ({ key, value: company }))].find(item => item.value === value).key; };
  /** One value in the place of another. */
  const correct = async (q, was, values) => save(q, { removed: [await keyOf(q, was)], ...values });
  const merge = async (names, name, drop = []) => good(me('POST', '/merge', { ids: await Promise.all(names.map(async q => (await person(q)).id)), name, drop }));
  const split = ({ person, joined }) => good(me('POST', `/${person.id}/split`, { people: joined }));
  /** Everybody here with their numbers, by name. */
  const everybody = async () => Object.fromEntries((await Promise.all((await good(me('POST', '/search', {}))).people.map(async ({ id }) => { const { name, view } = await good(me('GET', `/${id}`)); return [name, view.phones.map(phone => phone.value).join(' ')]; }))).sort());

  return { lab, me, ds, service, writer, ...steps, person, card, edit, add, numbers, row, make, writes, status, allow, quiet, review, turnOn, save, start, run, takeBack, log, differences, keyOf, correct, merge, split, everybody, close: async () => { setConfiguredPublicUrl(''); await lab.close(); } };
}
