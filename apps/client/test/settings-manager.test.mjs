// The instance's settings for administrators: saving sends what was changed there, and nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, click, mount, React, setupDom, typeInto } from './helpers/jsdom.mjs';
import { api } from '../src/api.ts';
import SettingsManager from '../src/components/admin/SettingsManager.tsx';

const setting = (key, value, updated_at = '2026-12-01T00:00:00.000Z') => ({ key, value, description: '', is_secret: key.endsWith('secret'), updated_at });
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

test('only what was changed is saved; defaults nobody stored keep following AWB', async t => {
  const dom = setupDom();
  const originals = { getSettings: api.getSettings, updateSettings: api.updateSettings };
  const stored = [
    setting('oauth.google.client_id', 'login.apps.googleusercontent.com'), setting('oauth.google.client_secret', 'GOCS••••alue'), setting('operator.model_tier.top', 'a-default-of-awb', null),
    setting('contacts.google.client_id', '', null), setting('contacts.google.client_secret', '', null),
  ];
  const saved = [];
  api.getSettings = async () => stored.map(item => ({ ...item }));
  api.updateSettings = async settings => { saved.push(settings); stored.find(item => item.key === 'contacts.google.client_id').value = settings['contacts.google.client_id']; };
  const view = mount(React.createElement(SettingsManager));
  t.after(() => { view.unmount(); Object.assign(api, originals); dom.cleanup(); });
  await flush();

  const field = name => view.container.querySelector(`#contacts-google-${name}`);
  const save = () => [...view.container.querySelectorAll('button')].find(button => button.textContent.includes('Save Settings'));
  assert.equal(save().disabled, true, 'nothing to save yet');
  typeInto(field('id'), '1-contacts.apps.googleusercontent.com');
  assert.equal(save().disabled, false);
  typeInto(field('id'), '');
  assert.equal(save().disabled, true, 'back to what is stored');

  typeInto(field('id'), '1-contacts.apps.googleusercontent.com');
  typeInto(field('secret'), 'made-up-secret');
  click(save());
  await flush();
  assert.deepEqual(saved, [{ 'contacts.google.client_id': '1-contacts.apps.googleusercontent.com', 'contacts.google.client_secret': 'made-up-secret' }]);
  assert.equal(save().disabled, true);
  assert.equal(field('secret').value, '', 'the page shows what the server says now');
});
