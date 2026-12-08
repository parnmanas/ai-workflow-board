// Test ACP agent started by the production Runtime Host session runner. Its login
// program asks for the login through the manager's `with-logins` (the session env
// carries no login), as an agent does. The only result written to disk is a status.
import { chromium } from '@playwright/test';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const withLogins = fileURLToPath(new URL('./with-logins-cli.mjs', import.meta.url));

// `with-logins --login <id> -- node login-agent.mjs --sign-in`; a refusal runs nothing.
function signInWithLogins() {
  return new Promise(resolve => {
    execFile(process.execPath, ['--import', import.meta.resolve('tsx'), withLogins, '--login', process.env.FIXTURE_LOGIN_ID,
      '--reason', 'browser fixture sign-in', '--', process.execPath, self, '--sign-in'], { env: process.env, timeout: 60_000 },
    (error, stdout) => resolve(error ? (error.code === 1 && !stdout ? 'no-credentials' : 'agent-login-failed') : stdout.trim()));
  });
}

if (process.argv.includes('--sign-in')) {
  let status;
  try { status = await signIn(); } catch { status = 'agent-login-failed'; }
  process.stdout.write(status);
  process.exit(0);
}

async function signIn() {
  const origin = new URL(process.env.FIXTURE_SITE);
  if (origin.protocol !== 'https:' || origin.hostname !== '127.0.0.1') throw new Error('Wrong test origin');
  const username = process.env[process.env.FIXTURE_USERNAME_NAME];
  const password = process.env[process.env.FIXTURE_PASSWORD_NAME];
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    args: ['--disable-background-networking', '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1'],
  });
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin.origin ? route.continue() : route.abort());
    const page = await context.newPage();
    if (username === undefined && password === undefined) {
      const response = await page.goto(origin.origin + '/account');
      return response.status() === 401 ? 'no-credentials' : 'unexpected-session';
    }
    if (username === undefined || password === undefined) return 'partial-credentials';
    await page.goto(origin.origin);
    await page.locator('[name=username]').fill(username);
    await page.locator('[name=password]').fill(password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL(origin.origin + '/account', { timeout: 5000 });
    return (await page.textContent('body')) === 'Signed in' ? 'authenticated' : 'rejected';
  } finally { await browser.close(); }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id == null) continue;
  let result = {};
  if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
  if (method === 'session/new') {
    let status;
    try { status = await signInWithLogins(); } catch { status = 'agent-login-failed'; }
    await writeFile(process.env.FIXTURE_RESULT, status);
    result = { sessionId: randomUUID() };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
