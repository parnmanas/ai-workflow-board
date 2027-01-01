import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { Controller, Get, Patch, Body, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SystemSetting } from '../../entities/SystemSetting';
import { AdminGuard } from '../../common/guards/admin.guard';
import { encrypt, decrypt } from '../../services/encryption.service';
import { maskSecret } from '../../common/mask';
import { sessionStore, DEFAULT_MAX_SESSIONS } from '../../modules/mcp/internal/session-store';
import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } from '../contacts/google/contact-google.service';
import { LIVE_CHOICES, LIVE_PROVIDERS, PHONE_ROUTES, VOICE_SETTING_DEFINITIONS, invalidateVoiceConfig } from '../voice/voice-config';
import { domesticNumber } from '../voice/voice-phone-kat-stream';
import { validLiveVoiceSetting } from '../voice/live-voices';
import { OPERATOR_INSTRUCTION_SETTING_DEFINITIONS, invalidateOperatorInstructions } from '../voice/operator-instructions';
import { PUBLIC_URL_DETECTED_SETTING, PUBLIC_URL_SETTING, learnedPublicUrl, normalizeConfiguredBase, setConfiguredPublicUrl } from '../../common/public-url';

const SETTING_DEFINITIONS: Record<string, { description: string; is_secret: boolean; default_value: string; read_only?: boolean }> = {
  [PUBLIC_URL_SETTING]: {
    description: 'Address people use to reach this AWB (links in notifications and mail, OAuth callbacks). Leave empty to use the address learned from an admin browser.',
    is_secret: false,
    default_value: '',
  },
  [PUBLIC_URL_DETECTED_SETTING]: {
    description: 'Address learned from the browser of an admin who opened AWB. Used when no address is set above.',
    is_secret: false,
    default_value: '',
    read_only: true,
  },
  'business.mcp.northwest.client_id': {
    description: 'OAuth client ID Northwest Registered Agent issued to this AWB (redirect: <AWB address>/api/business-mcp/oauth/callback). Empty = shared public client.',
    is_secret: false,
    default_value: '',
  },
  'business.mcp.northwest.client_secret': {
    description: 'Client secret for the Northwest OAuth client, if one was issued. Stored encrypted.',
    is_secret: true,
    default_value: '',
  },
  'embedding.provider': { description: 'Embedding provider (openai or none)', is_secret: false, default_value: 'none' },
  'embedding.api_key': { description: 'API key for the embedding provider', is_secret: true, default_value: '' },
  'embedding.model': { description: 'Embedding model name', is_secret: false, default_value: 'text-embedding-3-small' },
  'mcp.max_sessions': {
    description: 'Hard cap on concurrent MCP sessions. When exceeded, the oldest-idle session is evicted (LRU). Idle sessions still expire after 10 minutes regardless.',
    is_secret: false,
    default_value: String(DEFAULT_MAX_SESSIONS),
  },
  'oauth.google.enabled': {
    description: 'Enable Google OAuth login button on the sign-in page (true/false)',
    is_secret: false,
    default_value: 'false',
  },
  'oauth.google.client_id': {
    description: 'Google OAuth 2.0 client ID (from Google Cloud Console → Credentials)',
    is_secret: false,
    default_value: '',
  },
  'oauth.google.client_secret': {
    description: 'Google OAuth 2.0 client secret. Stored encrypted.',
    is_secret: true,
    default_value: '',
  },
  [GOOGLE_CLIENT_ID]: {
    description: 'OAuth client ID for importing Google Contacts (redirect: <AWB address>/api/contacts/google/callback, scope contacts.readonly). Apart from Google login.',
    is_secret: false,
    default_value: '',
  },
  [GOOGLE_CLIENT_SECRET]: {
    description: 'Client secret for importing Google Contacts. Stored encrypted.',
    is_secret: true,
    default_value: '',
  },
  // 음성 게이트웨이 — 의미는 voice 모듈이 안다(docs/voice-operator.md).
  ...VOICE_SETTING_DEFINITIONS,
  // operator 지침에 채워 넣는 등급→모델 이름(docs/voice-operator.md "지침").
  ...OPERATOR_INSTRUCTION_SETTING_DEFINITIONS,
};

/**
 * Pushes the value freshly-saved-to-DB into the running process. Settings
 * with side effects beyond the DB row (i.e., they configure live state
 * somewhere in the app) opt in here. Called from update() after the row
 * is persisted; new keys with no side effect can omit the entry.
 */
function applyLiveSettingChange(key: string, rawValue: string): void {
  if (key === PUBLIC_URL_SETTING) setConfiguredPublicUrl(rawValue);
  if (key === 'mcp.max_sessions') {
    const n = parseInt(rawValue, 10);
    if (Number.isFinite(n) && n > 0) sessionStore.setMaxSessions(n);
  }
}

@ApiBearerAuth('user-session')
@ApiTags('settings')
@Controller('api/admin/settings')
@UseGuards(AdminGuard)
export class SettingsController {
  constructor(
    @InjectRepository(SystemSetting) private readonly settingRepo: Repository<SystemSetting>,
  ) {}

  @Get()
  async list(@Res() res: Response) {
    const rows = await this.settingRepo.find();
    const rowMap = new Map(rows.map(r => [r.key, r]));

    const settings = Object.entries(SETTING_DEFINITIONS).map(([key, def]) => {
      const row = rowMap.get(key);
      let value = key === PUBLIC_URL_DETECTED_SETTING ? learnedPublicUrl() || row?.value || '' : row?.value ?? def.default_value;
      if (def.is_secret && value) {
        value = maskSecret(decrypt(value));
      }
      return {
        key,
        value,
        description: def.description,
        is_secret: def.is_secret,
        read_only: !!def.read_only,
        updated_at: row?.updated_at || null,
      };
    });

    return res.json(settings);
  }

  @Patch()
  async update(@Body() body: any, @Res() res: Response) {
    const { settings } = body;
    if (!settings || typeof settings !== 'object') {
      return res.status(400).json({ error: 'settings object is required' });
    }
    if (Object.entries(settings).some(([key, value]) => key.startsWith('voice.') && typeof value !== 'string')) {
      return res.status(400).json({ error: 'Voice settings must be strings.' });
    }
    if ('voice.live.provider' in settings && !(LIVE_CHOICES as readonly string[]).includes(settings['voice.live.provider'])) {
      return res.status(400).json({ error: 'Unknown live voice provider.' });
    }
    for (const provider of LIVE_PROVIDERS) {
      const key = `voice.live.${provider}.voice`;
      if (key in settings && !validLiveVoiceSetting(provider, settings[key])) {
        return res.status(400).json({ error: `Unsupported live voice for ${provider}.` });
      }
    }
    // 전화 목소리: OpenAI 는 GPT-Live 목소리 중 하나, ElevenLabs 는 라이브러리 voice id.
    for (const provider of ['openai', 'elevenlabs'] as const) {
      const key = `voice.phone.${provider}.voice`;
      if (key in settings && !validLiveVoiceSetting(provider, settings[key])) {
        return res.status(400).json({ error: `Unsupported phone voice for ${provider}.` });
      }
    }
    if ('voice.phone.enabled' in settings && !['true', 'false'].includes(settings['voice.phone.enabled'])) {
      return res.status(400).json({ error: 'Outbound calling must be true or false.' });
    }
    if ('voice.phone.monthly_call_limit' in settings && (!/^\d+$/.test(settings['voice.phone.monthly_call_limit']) || !Number.isSafeInteger(Number(settings['voice.phone.monthly_call_limit'])))) {
      return res.status(400).json({ error: 'Monthly call limit must be a non-negative whole number.' });
    }
    if ('voice.phone.openai.route' in settings && !['', ...PHONE_ROUTES].includes(settings['voice.phone.openai.route'])) {
      return res.status(400).json({ error: 'Phone connection must be kat or sip.' });
    }
    if (settings['voice.phone.kat.caller_number'] && !domesticNumber(settings['voice.phone.kat.caller_number'])) {
      return res.status(400).json({ error: 'KAT caller number must be a Korean number such as 07012345678.' });
    }
    const resultSecret = settings['voice.phone.kat.result_secret'];
    if (resultSecret && !isMasked(resultSecret) && resultSecret.length < 32) {
      return res.status(400).json({ error: 'KAT result tool secret must be at least 32 characters.' });
    }

    const results: any[] = [];
    for (const [key, value] of Object.entries(settings) as [string, string][]) {
      if (!SETTING_DEFINITIONS[key] || SETTING_DEFINITIONS[key].read_only) continue;
      const def = SETTING_DEFINITIONS[key];
      if (key === PUBLIC_URL_SETTING && value?.trim() && !normalizeConfiguredBase(value)) {
        return res.status(400).json({ error: 'Server address must be an http(s) URL such as https://awb.example.com' });
      }

      if (def.is_secret && value && isMasked(value)) continue;

      const storeValue = def.is_secret && value ? encrypt(value) : (value ?? '');

      let existing = await this.settingRepo.findOne({ where: { key } });
      if (existing) {
        existing.value = storeValue;
        existing = await this.settingRepo.save(existing);
      } else {
        existing = await this.settingRepo.save(this.settingRepo.create({
          key,
          value: storeValue,
          description: def.description,
          is_secret: def.is_secret ? 1 : 0,
        }));
      }
      // Push the saved value into any live in-process consumer. Non-secret
      // values are stored as-is; secrets aren't piped through this path
      // (no current setting needs live propagation of an encrypted value).
      if (!def.is_secret) {
        applyLiveSettingChange(key, storeValue);
      }
      results.push({
        key,
        value: def.is_secret && existing.value ? maskSecret(decrypt(existing.value)) : existing.value,
        updated_at: existing.updated_at,
      });
    }

    // 음성 설정은 짧게 캐시된다 — 키(secret)만 바꿔도 다음 요청부터 새 값을 쓰게 여기서 버린다.
    // (applyLiveSettingChange 는 secret 을 거치지 않으므로 그 안에 둘 수 없다.)
    if (Object.keys(settings).some((key) => key.startsWith('voice.'))) invalidateVoiceConfig();
    if (Object.keys(settings).some((key) => key.startsWith('operator.model_tier.'))) invalidateOperatorInstructions();

    return res.json({ success: true, updated: results });
  }
}

function isMasked(value: string): boolean {
  return value.includes('••••');
}
