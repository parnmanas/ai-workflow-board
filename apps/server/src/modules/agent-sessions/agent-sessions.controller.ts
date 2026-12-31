import { SessionCleanupService } from './session-cleanup.service';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, Res, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import {
  AGENT_SESSION_PROMPT_IMAGES_TOTAL_BYTES, AGENT_SESSION_PROMPT_MAX_CHARS, AGENT_SESSION_PROMPT_MAX_IMAGES,
} from '../../common/types/agent-sessions';
import { Request, Response } from 'express';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PERMISSIONS } from '../../common/types/permissions';
import { AgentSessionError, AgentSessionsService, type LocalFileKind } from './agent-sessions.service';
import { SessionWebAppsService } from './session-web-apps.service';
import { WebPreviewService } from './web-preview.service';
import { requestOrigin } from '../../common/public-url';

/**
 * `Range: bytes=START-[END]` 하나만 받는다 — 화면이 쓰는 모양이 그것뿐이다. 여러 구간과 끝에서 세는
 * 구간(`bytes=-N`)은 null(416). 헤더가 없으면 처음부터다.
 */
export function parseByteRange(header: string | undefined): { start: number; length?: number } | null {
  if (header === undefined || header === '') return { start: 0 };
  const m = /^bytes=(\d{1,15})-(\d{0,15})$/.exec(String(header).trim());
  if (!m) return null;
  const start = Number(m[1]);
  if (m[2] === '') return { start };
  const end = Number(m[2]);
  return end < start ? null : { start, length: end - start + 1 };
}

/**
 * 사용자 표면. 계정는 chat-rooms 와 같은 `X-Account-Id` 헤더 규약.
 * 모든 경로가 (Runtime Host, CLI) 아래에 있다 — 세션은 AWB 의 것이 아니라 그 장비의 것이다.
 */
@ApiBearerAuth('user-session')
@ApiTags('agent-sessions')
@Controller('api/agent-sessions')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermission(PERMISSIONS.USE_AGENT_SESSIONS)
export class AgentSessionsController {
  constructor(
    private readonly sessions: AgentSessionsService,
    private readonly previews: WebPreviewService,
    private readonly webApps: SessionWebAppsService,
    private readonly cleanup: SessionCleanupService,
  ) {}

  private accountId(req: Request, res: Response): string | null {
    const raw = req.headers['x-account-id'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value) {
      res.status(400).json({ error: 'account_required', message: 'X-Account-Id header is required' });
      return null;
    }
    return String(value);
  }

  private userId(req: Request): string {
    return (req as any).currentUser.id as string;
  }

  private previewSession(req: Request) {
    const { managerId, cli, sessionId } = req.params;
    return { managerId: String(managerId), cli: String(cli), sessionId: String(sessionId), accountId: (req as any).currentAccountId, userId: this.userId(req) };
  }

  @Get('hosts/:managerId/:cli/sessions/:sessionId/web-preview')
  previewOptions(@Req() req: Request, @Res() res: Response) {
    res.set('Cache-Control', 'no-store');
    return this.run(res, 200, async () => {
      const session = this.previewSession(req);
      const preview = await this.previews.options(session, requestOrigin(req));
      const { apps, active } = await this.webApps.options(session);
      return { ...preview, ...(apps.length ? { apps } : {}), active: preview.active + active };
    });
  }

  @Get('hosts/:managerId/:cli/sessions/:sessionId/workspace-files')
  listWorkspaceFiles(@Param('managerId') managerId: string, @Param('cli') cli: string, @Param('sessionId') sessionId: string,
    @Query('path') path: unknown, @Req() req: Request, @Res() res: Response) {
    const account = this.accountId(req, res);
    if (!account) return;
    res.set('Cache-Control', 'private, no-store');
    return this.run(res, 200, () => this.sessions.listWorkspaceFiles(account, this.userId(req), managerId, cli, sessionId, path ?? ''));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/workspace-files')
  uploadWorkspaceFile(@Param('managerId') managerId: string, @Param('cli') cli: string, @Param('sessionId') sessionId: string,
    @Body() body: any, @Req() req: Request, @Res() res: Response) {
    const account = this.accountId(req, res);
    if (!account) return;
    res.set('Cache-Control', 'private, no-store');
    return this.run(res, 201, () => this.sessions.uploadWorkspaceFile(account, this.userId(req), managerId, cli, sessionId,
      body?.path, body?.name, body?.base64));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/web-preview')
  openPreview(@Req() req: Request, @Body() body: any, @Res() res: Response) {
    res.set('Cache-Control', 'no-store');
    return this.run(res, 201, () => this.previews.open(this.previewSession(req), req.headers.authorization!.slice(7).trim(), body?.url, requestOrigin(req)));
  }

  @Delete('hosts/:managerId/:cli/sessions/:sessionId/web-preview')
  closePreviews(@Req() req: Request, @Res() res: Response) {
    const session = this.previewSession(req);
    this.webApps.close(session);
    return res.json(this.previews.close(session));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/web-preview/apps/:appId/open')
  openWebApp(@Param('appId') id: string, @Req() req: Request, @Res() res: Response) {
    res.set('Cache-Control', 'no-store');
    return this.run(res, 201, () => this.webApps.open(this.previewSession(req), req.headers.authorization!.slice(7).trim(), id));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/web-preview/apps/:appId/request')
  webAppRequest(@Param('appId') id: string, @Req() req: Request, @Body() body: any, @Res() res: Response) {
    res.set('Cache-Control', 'no-store');
    return this.run(res, 200, async () => {
      const { status, body: reply, cookie } = await this.webApps.request(this.previewSession(req), req.headers.authorization!.slice(7).trim(), id, body, req.headers.cookie || '');
      if (cookie) res.cookie(cookie.name, cookie.value, {
        path: req.originalUrl.split('?')[0].replace(/\/request$/, '/'), maxAge: cookie.maxAge, httpOnly: true,
        sameSite: 'strict', secure: requestOrigin(req).startsWith('https://'),
      });
      return { status, body: reply };
    });
  }

  @Delete('hosts/:managerId/:cli/sessions/:sessionId/web-preview/apps/:appId')
  closeWebApp(@Req() req: Request, @Body() body: any, @Res() res: Response) {
    if (typeof body?.grant === 'string') this.webApps.close(this.previewSession(req), body.grant);
    return res.json({ closed: true });
  }

  private async run(res: Response, status: number, fn: () => Promise<unknown>) {
    try {
      return res.status(status).json(await fn());
    } catch (err) {
      if (err instanceof AgentSessionError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      throw err;
    }
  }

  @Post('cleanup')
  cleanupSessions(@Req() req: Request, @Res() res: Response, @Body() body: unknown) {
    const account = this.accountId(req, res);
    if (!account) return;
    res.set('Cache-Control', 'no-store');
    return this.run(res, 200, () => this.cleanup.execute(account, this.userId(req), body));
  }

  @Get('hosts')
  async hosts(@Req() req: Request, @Res() res: Response) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 200, () => this.sessions.listHosts(account));
  }

  /** CLI 설정 — 이 Runtime Host 의 이 CLI 를 어떤 계정 Credential 로 인증할지. */
  @Get('hosts/:managerId/:cli/settings')
  async getSettings(@Param('managerId') managerId: string, @Param('cli') cli: string, @Req() req: Request, @Res() res: Response) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 200, () => this.sessions.getCliSettings(account, managerId, cli));
  }

  /**
   * `{ credential_id: string | null, default_config?: {...}, backend_profile_id?: string | null }`
   * `default_config` 는 부분 갱신이다 — 보낸 키만 바뀌고, null 이면 그 키를 지운다(어댑터 기본값으로).
   * `backend_profile_id` 는 생략하면 그대로 두고, null/'' 이면 핀을 지운다(CLI 기본 엔드포인트).
   */
  @Put('hosts/:managerId/:cli/settings')
  async setSettings(@Param('managerId') managerId: string, @Param('cli') cli: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 200, () => this.sessions.setCliSettings(account, this.userId(req), managerId, cli, body?.credential_id ?? null, body?.default_config, body?.backend_profile_id));
  }

  /**
   * 세션이 내보낸 이미지 한 장을 **바이트로** 돌려준다 — 브라우저가 `<img src>` 로 바로 읽는다.
   *
   * JSON 이 아니라 바이너리로 내보내는 이유: 전사 이벤트는 payload 상한이 있고 base64 는
   * 원본의 1.33배라, 스크린샷을 이벤트에 실으면 상한에 걸려 **조용히 사라졌다**. 그래서
   * 이벤트는 참조만 싣고 바이트는 이 경로로 받는다. 바이트는 AWB 에 저장되지 않고 매니저가
   * 장비에서 그때그때 읽어 온다(이 표면의 "세션 내용을 저장하지 않는다" 원칙 그대로).
   */
  @Get('hosts/:managerId/:cli/sessions/:sessionId/image/:imageRef')
  async image(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Param('imageRef') imageRef: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    try {
      let offset = 0;
      let size: number | undefined;
      do {
        if (res.destroyed) return;
        const chunk = await this.sessions.readImage(account, this.userId(req), managerId, cli, sessionId, imageRef, offset);
        if (size === undefined) {
          size = chunk.size;
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Length', String(size));
          res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
        } else if (size !== chunk.size) {
          throw new Error('Stored image changed during transfer.');
        }
        offset += chunk.bytes.length;
        if (offset === size) return res.end(chunk.bytes);
        await new Promise<void>((resolve, reject) => res.write(chunk.bytes, err => err ? reject(err) : resolve()));
      } while (offset < size);
    } catch (err: any) {
      if (res.headersSent) return res.destroy();
      const status = typeof err?.status === 'number' ? err.status : 500;
      return res.status(status).json({ error: err?.code || 'image_failed', message: err?.message || 'Could not read the image.' });
    }
  }

  /**
   * 에이전트가 답에 **경로로** 적은 미리보기 파일(`![alt](E:/…png)`, `[보고서](./report.html)`)의
   * 바이트 — Runtime Host 의 매니저가 그 장비에서 읽어 준다(이미지·html·md). 경로는 `?path=`,
   * 상대 경로의 기준은 `?cwd=`.
   *
   * 위 `image` 와 달리 캐시하지 않는다: 같은 경로의 파일은 다시 그려질 수 있다(Codex 앱이 경로로
   * 캐시해 덮어쓴 스크린샷을 옛 그림으로 보여 준 버그가 있다).
   */
  @Get('hosts/:managerId/:cli/sessions/:sessionId/local-image')
  async localImage(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Query('path') path: string,
    @Query('cwd') cwd: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    try {
      const image = await this.sessions.readLocalImage(account, this.userId(req), managerId, cli, sessionId, String(path ?? ''), String(cwd ?? ''));
      res.setHeader('Content-Type', image.mimeType);
      res.setHeader('Content-Length', String(image.bytes.length));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // html 을 이 URL 로 직접 열어도 스크립트가 돌지 않게 한다 — 화면의 iframe(`sandbox=""`)와
      // 별개로, URL 을 복사해 탭에 붙여넣는 경우까지 막는다.
      if (image.mimeType === 'text/html') res.setHeader('Content-Security-Policy', 'sandbox');
      res.setHeader('Cache-Control', 'no-store');
      return res.end(image.bytes);
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      return res.status(status).json({ error: err?.code || 'image_failed', message: err?.message || 'Could not read the image.' });
    }
  }

  /**
   * 에이전트가 답에 **경로로** 적은 영상(`![데모](./out/demo.mp4)`)의 한 조각 — `Range: bytes=START-[END]`.
   *
   * 응답은 언제나 206 + `Content-Range` 다(Range 가 없으면 `bytes=0-`). 한 번에 최대 8MiB 라 화면이
   * 끝까지 이어 받아 Blob URL 로 재생한다 — `<video src>` 는 Authorization 헤더를 보내지 못하므로 이미지와
   * 같은 방식이다(토큰을 쿼리에 싣는 두 번째 인증 경로를 만들지 않는다). `ETag` 는 파일 크기·mtime 이라
   * 화면이 조각 사이에 파일이 바뀐 것(다시 렌더한 영상)을 알아챈다.
   */
  @Get('hosts/:managerId/:cli/sessions/:sessionId/local-video')
  async localVideo(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Query('path') path: string,
    @Query('cwd') cwd: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.localFile('video', { managerId, cli, sessionId, path, cwd }, req, res);
  }

  /** 답에 **경로로** 적은 3D 모델(`![펜 트레이](./pen-tray.step)`)의 한 조각 — 주고받는 모양은 `local-video` 와 같다. */
  @Get('hosts/:managerId/:cli/sessions/:sessionId/local-model')
  async localModel(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Query('path') path: string,
    @Query('cwd') cwd: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.localFile('model', { managerId, cli, sessionId, path, cwd }, req, res);
  }

  private async localFile(
    kind: LocalFileKind,
    file: { managerId: string; cli: string; sessionId: string; path: string; cwd: string },
    req: Request,
    res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    const range = parseByteRange(req.headers.range);
    if (!range) return res.status(416).json({ error: 'bad_range', message: 'Send a single "bytes=START-[END]" range.' });
    try {
      const chunk = await this.sessions.readLocalFile(
        kind, account, this.userId(req), file.managerId, file.cli, file.sessionId, String(file.path ?? ''), String(file.cwd ?? ''), range.start, range.length,
      );
      res.status(206);
      res.setHeader('Content-Type', chunk.mimeType);
      res.setHeader('Content-Length', String(chunk.bytes.length));
      res.setHeader('Content-Range', `bytes ${chunk.offset}-${chunk.offset + chunk.bytes.length - 1}/${chunk.size}`);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('ETag', `"${chunk.size}-${chunk.mtimeMs}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      return res.end(chunk.bytes);
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      return res.status(status).json({ error: err?.code || `${kind}_failed`, message: err?.message || `Could not read the ${kind}.` });
    }
  }

  @Get('hosts/:managerId/:cli/sessions')
  async list(@Param('managerId') managerId: string, @Param('cli') cli: string, @Req() req: Request, @Res() res: Response) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 200, () => this.sessions.listSessions(account, this.userId(req), managerId, cli, (req as any).accessibleAccountIds));
  }

  /** `{ session_id?, cwd?, title?, force?, config_overrides?, settings_from?, credential_id? }` — session_id 없으면 새 세션(session/new), 있으면 복원(session/load).
   *  `settings_from` 은 새 세션이 Host 기본값 대신 그 세션의 실행 설정에서 시작하게 한다. `credential_id` 로 새 세션 하나의 로그인을 선택할 수 있다.
   *  `force` 는 잠금을 쥔 외부 프로세스까지 종료하고 연다(화면의 확인 대화상자를 거친 재요청). */
  @Post('hosts/:managerId/:cli/sessions')
  async open(@Param('managerId') managerId: string, @Param('cli') cli: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 201, () => this.sessions.openSession(account, this.userId(req), managerId, cli, {
      session_id: typeof body?.session_id === 'string' ? body.session_id : null,
      cwd: typeof body?.cwd === 'string' ? body.cwd : '',
      title: typeof body?.title === 'string' ? body.title : '',
      force: body?.force === true,
      config_overrides: body?.config_overrides,
      settings_from: typeof body?.settings_from === 'string' ? body.settings_from : null,
      ...(body && 'credential_id' in body ? { credential_id: body.credential_id } : {}),
    }));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/new-conversation')
  async newConversation(@Param('managerId') managerId: string, @Param('cli') cli: string, @Param('sessionId') sessionId: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 201, () => this.sessions.openSession(account, this.userId(req), managerId, cli, {
      new_conversation_from: sessionId, title: typeof body?.title === 'string' ? body.title : '',
    }));
  }

  @Get('hosts/:managerId/:cli/sessions/:sessionId/usage-limits')
  async usageLimits(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 200, () => this.sessions.getUsageLimits(account, this.userId(req), managerId, cli, sessionId));
  }

  @Get('hosts/:managerId/:cli/sessions/:sessionId')
  async get(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Query('before') before: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 200, () => this.sessions.getSession(account, this.userId(req), managerId, cli, sessionId, before));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/prompt')
  @UseInterceptors(FilesInterceptor('images', AGENT_SESSION_PROMPT_MAX_IMAGES, {
    // Busboy marks the file as truncated when it reaches (not exceeds) fileSize.
    limits: { fileSize: AGENT_SESSION_PROMPT_IMAGES_TOTAL_BYTES + 1, fields: 1, fieldSize: AGENT_SESSION_PROMPT_MAX_CHARS * 4 },
  }))
  async prompt(
    @UploadedFiles() files: { buffer: Buffer; mimetype: string }[] | undefined,
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Body() body: any,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    const images = files?.map(file => ({ bytes: file.buffer, mime_type: file.mimetype })) ?? body?.images;
    // Browsers encode line breaks as CRLF when submitting form fields.
    const text = files && typeof body?.text === 'string' ? body.text.replace(/\r\n/g, '\n') : body?.text;
    return this.run(res, 202, () => this.sessions.prompt(account, this.userId(req), managerId, cli, sessionId, text, images, { duringTurn: true, userPrompt: true }));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/permission')
  async permission(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Body() body: any,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 200, () => this.sessions.decidePermission(account, this.userId(req), managerId, cli, sessionId, body?.request_id, body?.option_id ?? null));
  }

  /** `{ elicitation_id, action: 'accept'|'decline'|'cancel', content? }` — 에이전트의 질문/폼(ACP elicitation)에 답한다. */
  @Post('hosts/:managerId/:cli/sessions/:sessionId/elicitation')
  async elicitation(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Body() body: any,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 200, () => this.sessions.answerElicitation(account, this.userId(req), managerId, cli, sessionId, body?.elicitation_id, body?.action, body?.content));
  }

  /** `{ config_id, value }` — 모델·reasoning 등 ACP session config option 변경. value 는 select 의 value id 또는 boolean. */
  @Post('hosts/:managerId/:cli/sessions/:sessionId/config-option')
  async setConfigOption(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Body() body: any,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 202, () => this.sessions.setConfigOption(account, this.userId(req), managerId, cli, sessionId, body?.config_id, body?.value));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/cancel')
  async cancel(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 202, () => this.sessions.cancel(account, this.userId(req), managerId, cli, sessionId));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/mode')
  async setMode(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Body() body: any,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 202, () => this.sessions.setMode(account, this.userId(req), managerId, cli, sessionId, body?.mode_id));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/repair-credential')
  async repairCredential(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 202, () => this.sessions.repairCredential(account, this.userId(req), managerId, cli, sessionId));
  }

  @Get('hosts/:managerId/:cli/sessions/:sessionId/settings')
  async sessionSettings(@Param('managerId') managerId: string, @Param('cli') cli: string, @Param('sessionId') sessionId: string, @Req() req: Request, @Res() res: Response) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 200, () => this.sessions.getSessionSettings(account, managerId, cli, sessionId));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/restart')
  async restart(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Body() body: any,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 202, () => this.sessions.restart(account, this.userId(req), managerId, cli, sessionId, body));
  }

  @Post('hosts/:managerId/:cli/sessions/:sessionId/close')
  async close(
    @Param('managerId') managerId: string,
    @Param('cli') cli: string,
    @Param('sessionId') sessionId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const account = this.accountId(req, res);
    if (!account) return;
    return this.run(res, 200, () => this.sessions.close(account, this.userId(req), managerId, cli, sessionId));
  }
}
