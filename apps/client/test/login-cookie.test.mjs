// loginCookie.ts: the login token travels in a cookie for the few addresses the browser opens by itself, not in the address.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, React } from './helpers/jsdom.mjs';
import { installFakeEventSource, mountWithBoardStream } from './helpers/boardStream.mjs';
import { rawResourceUrl } from '../src/api.ts';
import { contactsApi } from '../src/components/contacts/contactsApi.ts';
import { addressWithLogin, forgetLoginCookie } from '../src/loginCookie.ts';

function start(t, store) {
  const dom = setupDom({ url: 'https://awb.example/work' });
  const before = globalThis.localStorage;
  globalThis.localStorage = dom.window.localStorage;
  for (const [key, value] of Object.entries(store)) localStorage.setItem(key, value);
  forgetLoginCookie();
  t.after(() => { globalThis.localStorage = before; dom.cleanup(); });
  // What the browser would send to `path`: document.cookie shows exactly the cookies of the document's own path.
  return (path) => {
    const here = window.location.href;
    window.history.replaceState(null, '', path);
    const sent = document.cookie;
    window.history.replaceState(null, '', here);
    return sent;
  };
}

test('attachments and the stream sign in by cookie, and only they receive it', (t) => {
  const sentTo = start(t, { auth_token: 'tok-1' });
  assert.equal(rawResourceUrl('r1'), '/api/resources/r1/raw');
  assert.equal(rawResourceUrl('r1', { download: true }), '/api/resources/r1/raw?download=1');
  assert.equal(sentTo('/api/resources/r1/raw'), 'awb_login=tok-1');
  assert.equal(sentTo('/api/events/stream'), 'awb_login=tok-1');
  assert.equal(contactsApi.photoUrl('ph1'), '/api/contacts/photos/ph1');
  assert.equal(sentTo('/api/contacts/photos/ph1'), 'awb_login=tok-1');
  assert.equal(sentTo('/api/contacts/p1') + sentTo('/contacts'), '');
  assert.equal(sentTo('/api/tickets'), '');
  assert.equal(sentTo('/'), '');

  localStorage.setItem('auth_token', 'tok-2');
  rawResourceUrl('r1');
  assert.equal(sentTo('/api/events/stream'), 'awb_login=tok-2', 'a new login replaces the old one at once');
  forgetLoginCookie();
  assert.equal(sentTo('/api/events/stream') + sentTo('/api/resources/r1/raw'), '');
});

test('the live stream opens without a token in its address', (t) => {
  const sentTo = start(t, { auth_token: 'tok-1' });
  const { FakeEventSource, uninstall } = installFakeEventSource();
  const view = mountWithBoardStream(React.createElement('i'), { withAuth: false });
  t.after(() => { view.unmount(); uninstall(); });
  assert.deepEqual(FakeEventSource.instances.map((source) => source.url), ['/api/events/stream']);
  assert.equal(sentTo('/api/events/stream'), 'awb_login=tok-1');
});

test('a page that uses another server, or has no cookies, still signs in through the address', (t) => {
  const sentTo = start(t, { auth_token: 'tok-1', 'awb.serverUrl': 'https://other.example' });
  assert.equal(rawResourceUrl('r1', { download: true }), 'https://other.example/api/resources/r1/raw?download=1&token=tok-1');
  assert.equal(sentTo('/api/resources/r1/raw'), '', 'nothing is written for a server that cannot receive it');
  localStorage.removeItem('awb.serverUrl');
  Object.defineProperty(window.navigator, 'cookieEnabled', { value: false, configurable: true });
  assert.equal(addressWithLogin('/api/events/stream'), '/api/events/stream?token=tok-1');
  localStorage.removeItem('auth_token');
  assert.equal(addressWithLogin('/api/events/stream'), '/api/events/stream');
});
