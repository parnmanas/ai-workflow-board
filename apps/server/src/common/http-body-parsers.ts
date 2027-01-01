import { json, urlencoded, raw, type Request, type Response, type NextFunction } from 'express';
import type { INestApplication } from '@nestjs/common';
import { MEMO_CHUNK_BYTES, MEMO_FILE_MAX_BYTES } from '../modules/memos/memo-files.service';
import { memoTicket } from '../modules/memos/memo-tickets';
import { headerToken } from './login-token';
import { MAX_PHOTO_BYTES } from '../modules/contacts/contact-photos.service';
import { PHONE_TOKEN } from '../modules/contacts/contact-phone.service';
import { AGENT_SESSION_PROMPT_BODY_MAX_BYTES, AGENT_SESSION_PROMPT_IMAGES_TOTAL_BYTES, AGENT_SESSION_PROMPT_MAX_CHARS } from './types/agent-sessions';

// Shared HTTP body-parser wiring for the Express adapter.
//
// Extracted from main.ts so the in-process QA test harness (test/helpers/boot.mjs)
// can mount the EXACT same parsers the production server does. Without this, a
// test app booted via NestFactory.create + app.listen has only Express's stock
// 100KB body parser and NO raw route for /api/resources/upload — so raw-byte
// media uploads arrived with an empty req.body and the handler 400'd
// ("request body is empty"), even though production was fine (ticket 5e5959ef,
// comment-media-e2e). Keep this the single source of truth for both call sites.
export function applyHttpBodyParsers(app: INestApplication): void {
  const parseVault = json({ limit: '1mb' });
  app.use('/api/site-access', (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'private, no-store');
    // Retired device clients must fail closed before submitting an approval or collecting a login.
    if (!/^\/vault(?:\/|$)/i.test(req.path)) {
      return res.status(410).json({ error: 'Device approvals have been retired. Use the AWB password manager and site_action with mode logins.' });
    }
    if (req.method === 'POST' && !req.is('application/json')) {
      return res.status(415).json({ error: 'JSON required' });
    }
    return parseVault(req, res, next);
  });
  // Raw binary upload for media resources — mounted BEFORE the global json
  // parser and scoped to a single route so it claims that path's body as a
  // Buffer instead of letting json() try (and fail) to parse it. Raw bytes
  // carry no base64 inflation and stream straight through. Cap at 200MB —
  // generous for real attachments, still a bound. Overflow surfaces a clear
  // 413 (see AllExceptionsFilter's entity.too.large handling).
  app.use('/api/resources/upload', raw({ type: () => true, limit: '200mb' }));

  // Files of memos (docs/memos.md): the browser sends parts; an agent sends one whole file, and only one it has a ticket for.
  app.use('/api/memos/files/:file/chunks', raw({ type: () => true, limit: MEMO_CHUNK_BYTES }));
  const parseMemoUpload = raw({ type: () => true, limit: MEMO_FILE_MAX_BYTES });
  app.use('/api/memos/files/upload', (req: Request, res: Response, next: NextFunction) =>
    memoTicket(req.headers['x-memo-ticket'], 'add') ? parseMemoUpload(req, res, next) : res.status(401).json({ error: 'memo_ticket_invalid' }));

  // Contacts (docs/contacts.md): a picture as it is, and a phone's address book only with a token's shape. An address book file is
  // large; the controller reads it after the login was checked.
  app.use('/api/contacts/:id/photo', raw({ type: () => true, limit: MAX_PHOTO_BYTES }));
  const parsePhoneContacts = json({ limit: '20mb' });
  app.use('/api/contacts/ingest', (req: Request, res: Response, next: NextFunction) =>
    PHONE_TOKEN.test(headerToken(req)) ? parsePhoneContacts(req, res, next) : res.status(401).json({ error: 'contact_token' }));

  // 음성 발화 업로드(docs/voice-operator.md) — 같은 이유로 raw 로 잡는다. 녹음 한 건의 상한은
  // 2분이라(webm/opus ≈ 1MB/분) 25MB 면 넉넉하다.
  app.use('/api/voice/transcribe', raw({ type: () => true, limit: '25mb' }));
  app.use('/api/voice/lab/transcribe', raw({ type: () => true, limit: '25mb' }));
  app.use('/api/voice/speaker/enroll', raw({ type: () => true, limit: '25mb' }));

  // 메일 공급자 webhook(docs/marketing.md "공급자 이벤트") — 서명이 받은 바이트 그대로에 대한 것이라 raw 로 잡는다.
  // 이벤트 묶음은 작고(5MB), Inbound Parse 는 첨부까지 한 번에 오므로 공급자 상한(30MB)에 맞춘다.
  const emailEventsRaw = raw({ type: () => true, limit: '5mb' });
  const emailInboundRaw = raw({ type: () => true, limit: '30mb' });
  app.use('/api/m/email', (req: any, res: any, next: any) =>
    (String(req.path || '').endsWith('/inbound') ? emailInboundRaw : emailEventsRaw)(req, res, next));
  app.use('/api/business-integrations/webhooks', raw({ type: () => true, limit: '1mb' }));

  // 운동 파일 가져오기(docs/wellness.md) — GPX · TCX · FIT 한 개를 바이트 그대로 받는다. 상한은
  // modules/wellness/import/files.ts 의 MAX_IMPORT_BYTES 와 같다.
  app.use('/api/wellness/import', raw({ type: () => true, limit: '30mb' }));
  // 휴대폰이 보내는 건강 기록(Health Connect · Health Auto Export) — 몇 주치 운동 경로가 한 번에 오면 10MB 를
  // 넘는다. 세션 없이 들어오는 경로라 수신 토큰 모양이 아닌 요청은 본문을 읽기 전에 돌려보낸다(토큰 확인은 서비스).
  const parseWellnessIngest = json({ limit: '50mb' });
  app.use('/api/wellness/ingest', (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!/^Bearer awbh_[A-Za-z0-9_-]{20,100}$/.test(String(req.headers.authorization || ''))) return res.status(401).json({ error: '수신 토큰을 확인하세요.' });
    return parseWellnessIngest(req, res, next);
  });

  // 매니저의 세션 RPC 응답(docs/agent-sessions.md) — 아래 10MB 보다 큰 답이 정상이다. 이미지 한 조각이
  // 최대 8MiB라 base64 로 10.7MiB 가 되고, 기록은 6MiB 까지
  // 온다. 10MB 로 받으면 큰 이미지의 응답이 413 으로 버려져 화면은 타임아웃만 봤다. 매니저는 큰 응답을
  // gzip 으로 보내지만 이 상한은 푼 크기로 잰다.
  app.use('/api/agent/sessions/rpc', json({ limit: '16mb' }));

  // Browsers send files as multipart. Bound the whole request before Multer
  // buffers any files. Older clients send JSON with individually padded base64.
  app.use('/api/agent-sessions/hosts/:managerId/:cli/sessions/:sessionId/prompt',
    (req: Request, res: Response, next: NextFunction) => {
      if (req.is('multipart/form-data')) {
        const length = Number(req.headers['content-length']);
        if (!Number.isSafeInteger(length)) return res.status(411).json({ error: 'length_required' });
        if (length > AGENT_SESSION_PROMPT_IMAGES_TOTAL_BYTES + AGENT_SESSION_PROMPT_MAX_CHARS * 4 + 64 * 1024) {
          return res.status(413).json({ error: 'image_too_large' });
        }
      }
      next();
    },
    json({ limit: AGENT_SESSION_PROMPT_BODY_MAX_BYTES }));

  // Raise the JSON/urlencoded limit from Express's 100KB default to 10MB. Agent
  // plugins ship proxy.log error/event batches (up to 500 entries) that routinely
  // cross 100KB; the default silently bounced them as Express catch-all 404s.
  app.use(json({ limit: '10mb' }));
  app.use(urlencoded({ limit: '10mb', extended: true }));

  // Body-parser errors (e.g. PayloadTooLargeError / `entity.too.large` when a
  // body exceeds the limit above) are thrown from Express MIDDLEWARE — they
  // never enter the Nest execution context, so AllExceptionsFilter cannot see
  // them. Without this handler the request fell through to Express's default
  // 404 ("Cannot POST …"), so an oversize body was indistinguishable from a
  // wrong URL. Mounting an Express error-handling middleware right after the
  // parsers maps those to a clean 413 with a user-facing message (ticket
  // ff3e7337 intent; harness gap surfaced in 5e5959ef). Anything that isn't a
  // body-parser error is handed straight back to Nest's pipeline via next(err).
  app.use((err: any, _req: any, res: any, next: any) => {
    if (!err) return next();
    const status = err.status ?? err.statusCode;
    const isTooLarge = err.type === 'entity.too.large' || status === 413;
    if (isTooLarge) {
      return res
        .status(413)
        .json({ error: 'File too large — the upload exceeds the maximum allowed size.' });
    }
    return next(err);
  });
}
