import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Request, Response } from 'express';
import { AuthGuard } from '../../common/guards/auth.guard';
import { AdminGuard } from '../../common/guards/admin.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PERMISSIONS } from '../../common/types/permissions';
import { VoiceError, VoiceService } from './voice.service';
import { VoiceAnnouncerService } from './voice-announcer.service';
import { VoicePresenceService } from './voice-presence.service';
import { VoiceSupportService } from './voice-support.service';
import { OperatorProposalError, OperatorProposalService } from './operator-proposal.service';
import {
  OperatorInputError,
  createOperatorEntry,
  patchOperatorEntry,
  putOperatorEntry,
  readOperators,
  updateOperators,
} from './operator-config';
import { OperatorGuidanceError, readOperatorGuidance, writeOperatorGuidance } from './operator-instructions';
import { matchWakeOperator, toWakeMatchResponse } from './wake-match';
import { VOICE_PREVIEW_SENTENCES } from './voice-catalog';

async function run(res: Response, fn: () => Promise<unknown> | unknown) {
  try {
    return res.status(200).json(await fn());
  } catch (err) {
    if (err instanceof VoiceError) return res.status(err.status).json({ error: err.code, message: err.message });
    throw err;
  }
}

function audioBody(req: Request): { audio: Buffer; mimeType: string } {
  // http-body-parsers.ts 가 이 경로의 본문을 raw Buffer 로 잡아 둔다.
  // 형식은 codecs 까지 그대로 넘긴다(`audio/webm;codecs=opus`) — 공급자가 판정에 쓴다.
  const audio = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  return { audio, mimeType: String(req.headers['content-type'] || 'application/octet-stream') };
}

async function sendAudio(res: Response, fn: (signal: AbortSignal) => Promise<{
  audio: Buffer; contentType: string; provider: string; estimatedUsd?: number;
}>, lab = false) {
  const abort = new AbortController();
  const onClose = () => abort.abort();
  res.once('close', onClose);
  try {
    const started = performance.now();
    const out = await fn(abort.signal);
    if (abort.signal.aborted) return;
    if (lab) {
      res.setHeader('X-Voice-Synthesis-Ms', Math.round(performance.now() - started));
      if (out.estimatedUsd !== undefined) res.setHeader('X-Voice-Estimated-Usd', out.estimatedUsd);
    }
    res.setHeader('Content-Type', out.contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Voice-Provider', out.provider);
    return res.status(200).send(out.audio);
  } catch (err) {
    if (abort.signal.aborted) return;
    if (err instanceof VoiceError) return res.status(err.status).json({ error: err.code, message: err.message });
    throw err;
  } finally {
    res.off('close', onClose);
  }
}

/**
 * 음성 게이트웨이(docs/voice-operator.md). 엔진 키는 서버 설정에만 있다 — 화면은 녹음한 바이트를
 * 보내 글자를 받고, 글자를 보내 소리를 받는다. 비용이 드는 경로라 기본은 admin 전용 권한이다.
 */
@ApiBearerAuth('user-session')
@ApiTags('voice')
@Controller('api/voice')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermission(PERMISSIONS.USE_VOICE)
export class VoiceController {
  constructor(
    private readonly voice: VoiceService,
    private readonly announcer: VoiceAnnouncerService,
    private readonly presence: VoicePresenceService,
    private readonly support: VoiceSupportService,
  ) {}

  /** 엔진이 켜져 있고 쓸 수 있는가. admin 에게는 Voice lab 이 비교할 공급자 목록도 준다. */
  @Get('config')
  async config(@Req() req: Request, @Res() res: Response) {
    const isAdmin = (req as any).currentUser?.role === 'admin';
    return run(res, () => this.voice.status(isAdmin));
  }

  /**
   * 발화 하나(raw 오디오 본문, Content-Type = 녹음 형식) → `{ text, provider, model, latency_ms }`.
   * `?purpose=wake` 는 잠든 operator 를 부르는 말을 확인하는 상시 청취다 — 자체 호스팅 엔진에서만 받는다.
   */
  @Post('transcribe')
  async transcribe(@Req() req: Request, @Query('purpose') purpose: string, @Res() res: Response) {
    const { audio, mimeType } = audioBody(req);
    return run(res, () => this.voice.transcribe(audio, mimeType, undefined, purpose === 'wake' ? 'wake' : 'utterance', (req as any).currentUser.id));
  }

  @Get('speaker')
  async speaker(@Req() req: Request, @Res() res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return run(res, () => this.voice.speakerProfile((req as any).currentUser.id));
  }

  @Post('speaker/enroll')
  async enrollSpeaker(@Req() req: Request, @Res() res: Response) {
    const { audio, mimeType } = audioBody(req);
    return run(res, () => this.voice.enrollSpeaker((req as any).currentUser.id, audio, mimeType));
  }

  @Patch('speaker')
  async updateSpeaker(@Req() req: Request, @Body() body: any, @Res() res: Response) {
    return run(res, () => this.voice.updateSpeaker((req as any).currentUser.id, body ?? {}));
  }

  @Delete('speaker')
  async removeSpeaker(@Req() req: Request, @Res() res: Response) {
    return run(res, () => this.voice.removeSpeaker((req as any).currentUser.id));
  }

  @Get('lab/models')
  @UseGuards(AdminGuard)
  async sttModels(@Res() res: Response) {
    return run(res, () => this.voice.localModels());
  }

  /**
   * `{ text, summary? }`(화면용 답) → `{ chunks }`(읽을 조각). `summary` 면 첫 문단만(operator 의 답). 엔진을 부르지 않는다.
   * `{ units: string[] }`(레포트 읽어주기의 문단들) → `{ units: string[][] }` — 단위마다 같은 규칙, 순서 그대로.
   */
  @Post('speakable')
  async speakable(@Body() body: any, @Res() res: Response) {
    if (body?.units !== undefined) return run(res, () => ({ units: this.voice.speakableUnits(body.units) }));
    return run(res, () => ({ chunks: this.voice.speakable(typeof body?.text === 'string' ? body.text : '', body?.summary === true, body?.partial === true) }));
  }

  /** `{ text }`(읽을 조각 하나) → 오디오 바이트. */
  @Post('speech')
  async speech(@Body() body: any, @Res() res: Response) {
    return sendAudio(res, (signal) => this.voice.synthesize(typeof body?.text === 'string' ? body.text : '', undefined, signal));
  }

  @Post('speech/stream')
  async streamSpeech(@Body() body: any, @Res() res: Response) {
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once('close', onClose);
    try {
      await this.voice.streamSpeech(typeof body?.text === 'string' ? body.text : '', abort.signal, async (audio, provider, lifetime) => {
        res.status(200);
        res.setHeader('Content-Type', 'audio/pcm');
        res.setHeader('X-Audio-Sample-Rate', '24000');
        res.setHeader('X-Audio-Channels', '1');
        res.setHeader('Access-Control-Expose-Headers', 'X-Audio-Sample-Rate, X-Audio-Channels, X-Voice-Provider');
        res.setHeader('X-Voice-Provider', provider);
        res.setHeader('Cache-Control', 'no-store, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        const reader = audio.getReader();
        let bytes = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            lifetime.throwIfAborted();
            bytes += value.length;
            if (!res.write(value)) {
              await new Promise<void>((resolve, reject) => {
                const cleanup = () => { res.off('drain', drain); lifetime.removeEventListener('abort', close); };
                const drain = () => { cleanup(); resolve(); };
                const close = () => { cleanup(); reject(new Error('Audio client disconnected')); };
                res.once('drain', drain); lifetime.addEventListener('abort', close, { once: true });
                if (lifetime.aborted) close();
              });
            }
          }
          if (!bytes) throw new VoiceError(502, 'voice_tts_empty', 'TTS returned no audio.');
          if (bytes % 2) throw new Error('Truncated PCM sample');
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      });
      res.end();
    } catch (err) {
      if (abort.signal.aborted) return;
      if (res.headersSent) res.destroy(err instanceof Error ? err : undefined);
      else if (err instanceof VoiceError) res.status(err.status).json({ error: err.code, message: err.message });
      else throw err;
    } finally {
      res.off('close', onClose);
    }
  }

  /**
   * 이 탭이 지금 보고 있는 세션 — `{ tab_id, session: { manager_id, cli, session_id } | null, visible }`.
   * 보고 있는 세션의 완료는 operator 에게 보고하지 않는다. 화면이 바뀔 때와 30초마다 온다.
   */
  @Put('presence')
  async reportPresence(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const tabId = str(body?.tab_id, 64);
    if (!tabId) return res.status(400).json({ error: 'tab_id_required', message: 'tab_id is required.' });
    const s = body?.session;
    const session = s && str(s.manager_id, 128) && str(s.cli, 64) && str(s.session_id, 256)
      ? { manager_id: str(s.manager_id, 128), cli: str(s.cli, 64), session_id: str(s.session_id, 256) }
      : null;
    this.presence.update((req as any).currentUser.id, tabId, session, body?.visible !== false);
    return res.status(204).end();
  }

  /**
   * 이 단말의 음성 지원 스위치 — `{ device_id, enabled }`. 켤 때 · 끌 때 · 앱이 열릴 때 온다. 사용자의 단말이 모두
   * 꺼져 있으면 세션 완료를 operator 에게 보고하지 않는다(`VoiceSupportService`). 답: `{ operator_reports }`.
   */
  @Put('support')
  async reportSupport(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const deviceId = typeof body?.device_id === 'string' ? body.device_id.trim().slice(0, 64) : '';
    if (!deviceId) return res.status(400).json({ error: 'device_id_required', message: 'device_id is required.' });
    if (typeof body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled_required', message: 'enabled must be true or false.' });
    const operatorReports = await this.support.report((req as any).currentUser.id, deviceId, body.enabled);
    return res.status(200).json({ operator_reports: operatorReports });
  }

  /** 음성 알림(`voice_announcement`)의 소리 — 받는 사람만. 처음 요청될 때 합성한다. */
  @Get('announcements/:id/audio')
  async announcementAudio(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    const userId = (req as any).currentUser.id as string;
    return sendAudio(res, async () => ({ ...(await this.announcer.audio(id, userId)), provider: 'announcement' }));
  }
}

/**
 * Voice lab — 엔진 고르기(bake-off)용. 키가 있는 공급자를 골라 같은 발화·문장을 나란히 비교한다.
 * 설정된 활성 공급자와 무관하게 부를 수 있으므로 admin 전용이다.
 */
@ApiBearerAuth('user-session')
@ApiTags('voice')
@Controller('api/voice/lab')
@UseGuards(AdminGuard)
export class VoiceLabController {
  constructor(private readonly voice: VoiceService) {}

  @Post('transcribe')
  async transcribe(@Req() req: Request, @Query('provider') provider: string, @Query('model') model: string, @Res() res: Response) {
    const { audio, mimeType } = audioBody(req);
    return run(res, () => this.voice.transcribe(audio, mimeType, { provider: provider || undefined, model: model || undefined }));
  }

  @Post('speech')
  async speech(@Body() body: any, @Res() res: Response) {
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    return sendAudio(res, (signal) => this.voice.synthesize(str(body?.text) ?? '', {
      provider: str(body?.provider),
      voice: str(body?.voice),
      model: str(body?.model),
    }, signal), true);
  }
}

/**
 * 목소리 고르기(docs/voice-operator.md "목소리 고르기") — Admin → Voice 의 엔진 카드. 키가 있는 엔진의 목록을 받고
 * 고르는 중인 목소리를 미리 듣는다. 고른 값은 Admin Settings(`voice.tts.<engine>.voice`)로 저장한다.
 * 목록 · 미리듣기는 저장된 키로 서버 안에서만 부르고, 비용이 드는 경로라 admin 전용이다.
 */
@ApiBearerAuth('user-session')
@ApiTags('voice')
@Controller('api/voice/engines')
@UseGuards(AdminGuard)
export class VoiceEnginesController {
  constructor(private readonly voice: VoiceService) {}

  /** `{ engines: TtsEngineView[], preview_sentences: { ko, en } }` — 목록은 싣지 않는다. */
  @Get()
  async engines(@Res() res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return run(res, async () => ({ engines: await this.voice.engines(), preview_sentences: VOICE_PREVIEW_SENTENCES }));
  }

  /** 그 엔진의 목소리 전부(하루 캐시). `?refresh=1` 은 캐시를 건너뛰고, `?model=` 은 고르는 중인 모델. */
  @Get(':provider/voices')
  async voices(@Param('provider') provider: string, @Query('refresh') refresh: string, @Query('model') model: string, @Res() res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return run(res, () => this.voice.voiceList(provider, refresh === '1' || refresh === 'true', typeof model === 'string' ? model : undefined));
  }

  /** 전화 에이전트에 설정된 목소리(ElevenLabs · KAT) — 읽기 전용. 통화를 걸지 않는다. */
  @Get('phone/agents')
  async phoneAgents(@Res() res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return run(res, () => this.voice.phoneAgentVoices());
  }

  /** 실시간 대화 모델의 연결 확인 — `{ ok, message, provider, checked_at }`. 대화를 열지 않는다. */
  @Post('live/:provider/check')
  async checkLive(@Param('provider') provider: string, @Res() res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return run(res, () => this.voice.checkLive(provider));
  }

  /** `{ voice?, model?, language: 'ko' | 'en' }` → 예문을 그 목소리로 읽은 소리. `X-Voice-Preview-Cache: hit|miss`. */
  @Post(':provider/preview')
  async preview(@Param('provider') provider: string, @Body() body: any, @Res() res: Response) {
    return sendAudio(res, async (signal) => {
      const out = await this.voice.previewVoice(provider, body ?? {}, signal);
      res.setHeader('X-Voice-Preview-Cache', out.cached ? 'hit' : 'miss');
      res.setHeader('X-Voice-Id', encodeURIComponent(out.voice));
      return out;
    });
  }
}

/**
 * Operators — 이름 붙은 Agent Session 들(docs/voice-operator.md "Operator"). 세션 화면에서 이름을 붙여
 * 등록하고, 사이드바의 OPERATORS 가 그 세션을 연다. "헤이 <이름>" 으로 부르면 깨어난다.
 * 등록·수정·해제는 admin 만 — 사이트를 다루는 에이전트이기 때문이다.
 */
@ApiBearerAuth('user-session')
@ApiTags('voice')
@Controller('api/voice/operators')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermission(PERMISSIONS.USE_VOICE)
export class VoiceOperatorsController {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  private visible(req: Request, list: Awaited<ReturnType<typeof readOperators>>) {
    const ids: string[] = (req as any).accessibleAccountIds || [];
    return list.filter(op => !!op.account_id && ids.includes(op.account_id));
  }

  private async write(res: Response, fn: () => Promise<unknown>) {
    try {
      return res.json(await fn());
    } catch (err) {
      if (err instanceof OperatorInputError || err instanceof OperatorGuidanceError) return res.status(err.status).json({ error: err.code, message: err.message });
      throw err;
    }
  }

  /** 운영 지침을 읽거나 고칠 계정 — 요청이 고른 계정이고, 이 사용자가 볼 수 있는 계정이어야 한다. */
  private guidanceAccount(req: Request, requested: unknown): string | null {
    const accountId = String((typeof requested === 'string' && requested.trim()) || (req as any).currentAccountId || '').trim();
    return accountId && (req as any).accessibleAccountIds?.includes(accountId) ? accountId : null;
  }

  /**
   * 운영 지침 — 그 계정의 모든 operator 가 고정 지침 뒤에 함께 받는 글(docs/voice-operator.md "지침"). 기본값은 위임
   * 규칙이다. `?account_id=` 를 생략하면 지금 고른 계정.
   */
  @Get('guidance')
  async guidance(@Query('account_id') accountIdInput: string, @Req() req: Request, @Res() res: Response) {
    const accountId = this.guidanceAccount(req, accountIdInput);
    if (!accountId) return res.status(403).json({ error: 'account_access_denied' });
    return this.write(res, () => readOperatorGuidance(this.dataSource, accountId));
  }

  /**
   * `{ account_id?, guidance }` — 운영 지침을 저장한다. `guidance: null` 은 기본값으로 되돌린다. 저장하면 그 계정의
   * operator 들이 다음 턴 앞에 새 지침 전문을 한 번 받는다(매니저가 판을 견준다).
   */
  @Put('guidance')
  async saveGuidance(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const accountId = this.guidanceAccount(req, body?.account_id);
    if (!accountId) return res.status(403).json({ error: 'account_access_denied' });
    if (body?.guidance === undefined) return res.status(400).json({ error: 'guidance_required', message: 'Send guidance (text), or null to restore the default.' });
    return this.write(res, () => writeOperatorGuidance(this.dataSource, accountId, body.guidance));
  }

  @Get()
  async list(@Req() req: Request, @Res() res: Response) {
    return res.json({ operators: this.visible(req, await readOperators(this.dataSource)) });
  }

  /**
   * `{ text }`(STT 글자) → 부르는 말이면 `{ operator, heard, rest, distance, form }`,
   * 아니면 `{ operator: null }`. Android 백그라운드 wake(네이티브 포그라운드 서비스)가
   * `transcribe?purpose=wake` 뒤에 부른다 — 판정 규칙은 `wake-match.ts`, 화면의
   * `wake.logic.ts`와 같은 규칙이다.
   */
  @Post('match')
  async matchWake(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const text = typeof body?.text === 'string' ? body.text.slice(0, 500) : '';
    return this.write(res, async () => toWakeMatchResponse(matchWakeOperator(text, this.visible(req, await readOperators(this.dataSource)))));
  }

  /** `{ name, aliases?, manager_id, cli, session_id, cwd?, title? }` — 이 세션을 이 이름의 operator 로 등록한다. */
  @Post()
  async create(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    if (typeof body?.manager_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.manager_id)) return res.status(400).json({ error: 'invalid_host_id' });
    const host = await this.dataSource.getRepository('RuntimeHost').findOneBy({ id: body.manager_id });
    if (!host?.is_active || !host.account_id || !(req as any).accessibleAccountIds?.includes(host.account_id)) {
      return res.status(403).json({ error: 'account_access_denied' });
    }
    const accountId = host.account_id;
    const execution = await this.dataSource.getRepository('AgentSessionExecution').findOneBy({ manager_id: host.id, cli: body.cli, session_id: body.session_id });
    if (execution && execution.account_id !== accountId) return res.status(403).json({ error: 'account_access_denied' });
    return this.write(res, () => updateOperators(this.dataSource, (list) => {
      const operator = createOperatorEntry({ ...body, account_id: accountId }, (req as any).currentUser.id, list.filter(op => op.account_id === accountId));
      return { next: putOperatorEntry(list, operator), result: { operator } };
    }));
  }

  /**
   * `{ name?, aliases?, title?, session_checker?, project_checker?, project_check_interval_hours? }` — 점검 전담(세션 ·
   * 프로젝트)을 맡기면 같은 계정의 다른 operator 는 그 역할을 내려놓는다.
   */
  @Patch(':id')
  async update(@Param('id') id: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.write(res, () => updateOperators(this.dataSource, (list) => {
      const current = this.visible(req, list).find((op) => op.id === id);
      if (!current) throw new OperatorInputError(404, 'operator_not_found', 'No such operator.');
      const operator = patchOperatorEntry(current, body, list.filter(op => op.account_id === current.account_id));
      return { next: putOperatorEntry(list, operator), result: { operator } };
    }));
  }

  /** 등록만 푼다 — 세션은 그 장비에 그대로 남는다. */
  @Delete(':id')
  async remove(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.write(res, () => updateOperators(this.dataSource, (list) => {
      if (!this.visible(req, list).some((op) => op.id === id)) throw new OperatorInputError(404, 'operator_not_found', 'No such operator.');
      const next = list.filter((op) => op.id !== id);
      return { next, result: { operators: this.visible(req, next) } };
    }));
  }
}

/**
 * 작업 제안(docs/voice-operator.md "작업 제안") — operator 가 다른 세션에 시키자고 남긴 프롬프트를 사용자가 보거나
 * 보내거나 거절한다. 보내는 것은 그 세션에 프롬프트를 넣는 일이라 음성 권한이 아니라 세션 권한으로 막는다.
 * 제안은 그것을 승인할 사용자에게만 보이고 그 사용자만 정한다.
 */
@ApiBearerAuth('user-session')
@ApiTags('voice')
@Controller('api/voice/proposals')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermission(PERMISSIONS.USE_AGENT_SESSIONS)
export class VoiceProposalsController {
  constructor(private readonly proposals: OperatorProposalService) {}

  private userId(req: Request): string {
    return (req as any).currentUser.id as string;
  }

  private async run(res: Response, fn: () => Promise<unknown>) {
    try {
      return res.status(200).json(await fn());
    } catch (err) {
      if (err instanceof OperatorProposalError) return res.status(err.status).json({ error: err.code, message: err.message });
      throw err;
    }
  }

  @Get()
  async list(@Req() req: Request, @Res() res: Response) {
    return this.run(res, async () => ({ proposals: await this.proposals.listForUser(this.userId(req)) }));
  }

  /** 승인 — 대상 세션이 한가하면 바로 보내고, 턴 중이면 그 턴이 끝날 때 보낸다(status `queued`). */
  @Post(':id/send')
  async send(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.run(res, async () => ({ proposal: await this.proposals.sendByUser(this.userId(req), id) }));
  }

  @Post(':id/dismiss')
  async dismiss(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.run(res, async () => ({ proposal: await this.proposals.dismiss(this.userId(req), id) }));
  }
}
