import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { promisify } from 'node:util';

// A separate HTTPS form login. A successful POST issues an HttpOnly session;
// only that session can open the protected page. No request bodies are logged.
export async function startLoginSite(directory, username, password) {
  const cert = join(directory, 'site.crt'), key = join(directory, 'site.key');
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert]);
  const session = randomUUID();
  let submissions = 0;
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      return res.end('<form method="post" action="/login"><input name="username" autocomplete="off"><input name="password" type="password"><button>Sign in</button></form>');
    }
    if (req.method === 'POST' && req.url === '/login') {
      submissions++;
      const parts = [];
      for await (const part of req) parts.push(part);
      const data = new URLSearchParams(Buffer.concat(parts).toString());
      if (data.get('username') === username && data.get('password') === password) {
        res.writeHead(303, { Location: '/account', 'Set-Cookie': 'fixture_session=' + session + '; Secure; HttpOnly; SameSite=Strict; Path=/' });
        return res.end();
      }
    }
    if (req.url === '/account' && req.headers.cookie === 'fixture_session=' + session) return res.end('Signed in');
    res.writeHead(401);
    res.end('Signed out');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: 'https://127.0.0.1:' + server.address().port,
    submissions: () => submissions,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}
