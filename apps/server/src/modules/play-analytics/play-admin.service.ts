import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { PlayApp } from '../../entities/PlayApp';
import { PlayIngestKey } from '../../entities/PlayIngestKey';
import { PlaySection } from '../../entities/PlaySection';
import { Project } from '../../entities/Project';
import { forgetPlayAliases } from './play-ingest.service';
import { forgetPlayKeys, hashPlayKey, newPlayKey, PLAY_KEY_PREFIX_LENGTH } from './play-keys';
import { PLAY_APP_KEY_RE, PLAY_CHANNELS, PLAY_ID_RE, PLAY_LANES } from './play-schema';

export class PlayInputError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'invalid_input') {
    super(message);
    this.name = 'PlayInputError';
  }
}

const CLIENT_KINDS = ['ue', 'web', 'node', 'other'] as const;
const CONSENT_MODES = ['ask', 'notice', 'off'] as const;
const CATALOG_LIMITS = { sections: 2000, steps: 5000, fail_causes: 500, marks: 50, aliases: 2000, retired: 2000, titleLanguages: 12, titleLength: 120 } as const;
const LANGUAGE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const fail = (message: string): never => { throw new PlayInputError(message); };

export interface PlayAppInput {
  app_key: string;
  name?: string;
  project_id?: string | null;
  client_kind?: string;
  enabled?: boolean;
  consent_mode?: string;
  privacy_contact?: string;
  daily_event_cap?: number;
  store_country?: boolean;
}

export interface PlayKeyInput {
  app_key: string;
  kind: 'client' | 'server';
  channels: string[];
  label?: string;
  /** sha256 of a key the caller generated and keeps to itself. The server then never sees the value. */
  key_sha256?: string;
  /** With key_sha256: the first characters of that key, for telling keys apart. */
  prefix?: string;
}

export const playAppView = (app: PlayApp) => ({
  id: app.id, account_id: app.account_id, app_key: app.app_key, name: app.name || app.app_key, project_id: app.project_id,
  client_kind: app.client_kind, enabled: app.enabled, consent_mode: app.consent_mode, privacy_contact: app.privacy_contact,
  daily_event_cap: app.daily_event_cap, store_country: app.store_country, churn_days: app.churn_days,
  raw_retention_days: app.raw_retention_days, detail_retention_days: app.detail_retention_days,
  catalog_at: app.catalog_at, last_event_at: app.last_event_at,
});

export const playKeyView = (key: PlayIngestKey) => ({
  id: key.id, kind: key.kind, channels: key.channels, prefix: key.prefix, label: key.label,
  revoked_at: key.revoked_at, last_used_at: key.last_used_at, created_at: key.created_at,
});

/** Titles: language code → short text. Anything else is refused rather than trimmed. */
function titlesOf(value: unknown, where: string): Record<string, string> | null {
  if (value === undefined || value === null) return null;
  if (!isPlain(value)) return fail(`${where}: title must be an object of language → text`);
  const entries = Object.entries(value);
  if (entries.length > CATALOG_LIMITS.titleLanguages) return fail(`${where}: at most ${CATALOG_LIMITS.titleLanguages} title languages`);
  const out: Record<string, string> = {};
  for (const [language, title] of entries) {
    if (!LANGUAGE_RE.test(language)) return fail(`${where}: "${language.slice(0, 20)}" is not a language code`);
    if (typeof title !== 'string' || !title.trim() || title.length > CATALOG_LIMITS.titleLength) return fail(`${where}: title.${language} must be 1–${CATALOG_LIMITS.titleLength} characters`);
    out[language] = title.trim();
  }
  return out;
}

const idOf = (value: unknown, where: string): string =>
  typeof value === 'string' && PLAY_ID_RE.test(value) ? value : fail(`${where}: id must match ${PLAY_ID_RE.source}`);

function listOf(value: unknown, name: string, max: number): Record<string, unknown>[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some(item => !isPlain(item))) return fail(`${name} must be a list of objects`);
  if (value.length > max) return fail(`${name}: at most ${max} entries`);
  return value as Record<string, unknown>[];
}

/**
 * Registering what is collected (docs/play-analytics.md "앱 등록", "키", "구간 목록"): apps, ingest keys and section
 * catalogs. Every method takes the owning account from its caller, who has already been checked; this
 * service never reads an account from the payload.
 */
@Injectable()
export class PlayAdminService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async findApp(accountId: string, appKey: string): Promise<PlayApp> {
    const app = typeof appKey === 'string' && PLAY_APP_KEY_RE.test(appKey)
      ? await this.dataSource.getRepository(PlayApp).findOneBy({ account_id: accountId, app_key: appKey }) : null;
    if (!app) throw new PlayInputError(`No play app "${String(appKey).slice(0, 64)}" in this account. Register it with save_play_app first.`, 404, 'app_not_found');
    return app;
  }

  /** Creates the app, or updates the named fields of an existing one. `app_key` never changes. */
  async saveApp(accountId: string, input: PlayAppInput): Promise<{ action: 'created' | 'updated'; app: ReturnType<typeof playAppView> }> {
    if (typeof input?.app_key !== 'string' || !PLAY_APP_KEY_RE.test(input.app_key)) fail(`app_key must match ${PLAY_APP_KEY_RE.source}`);
    const repo = this.dataSource.getRepository(PlayApp);
    const existing = await repo.findOneBy({ account_id: accountId, app_key: input.app_key });
    const app = existing ?? repo.create({ account_id: accountId, app_key: input.app_key, name: input.app_key });
    if (input.name !== undefined) {
      if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120) fail('name must be 1–120 characters');
      app.name = input.name.trim();
    }
    if (input.project_id !== undefined) {
      if (input.project_id === null || input.project_id === '') app.project_id = null;
      else {
        const project = UUID_RE.test(String(input.project_id)) ? await this.dataSource.getRepository(Project).findOneBy({ id: input.project_id }) : null;
        if (!project || project.account_id !== accountId) throw new PlayInputError('project_id is not a project of this account', 404, 'project_not_found');
        app.project_id = project.id;
      }
    }
    if (input.client_kind !== undefined) {
      if (!(CLIENT_KINDS as readonly string[]).includes(input.client_kind)) fail(`client_kind must be one of ${CLIENT_KINDS.join(', ')}`);
      app.client_kind = input.client_kind;
    }
    if (input.consent_mode !== undefined) {
      if (!(CONSENT_MODES as readonly string[]).includes(input.consent_mode)) fail(`consent_mode must be one of ${CONSENT_MODES.join(', ')}`);
      app.consent_mode = input.consent_mode;
    }
    if (input.enabled !== undefined) app.enabled = input.enabled === true;
    if (input.store_country !== undefined) app.store_country = input.store_country === true;
    if (input.privacy_contact !== undefined) {
      if (typeof input.privacy_contact !== 'string' || input.privacy_contact.length > 200) fail('privacy_contact must be at most 200 characters');
      app.privacy_contact = input.privacy_contact.trim();
    }
    if (input.daily_event_cap !== undefined) {
      if (!Number.isInteger(input.daily_event_cap) || input.daily_event_cap < 1000 || input.daily_event_cap > 50_000_000) fail('daily_event_cap must be 1000–50000000');
      app.daily_event_cap = input.daily_event_cap;
    }
    const saved = await repo.save(app);
    forgetPlayKeys();
    return { action: existing ? 'updated' : 'created', app: playAppView(saved) };
  }

  /**
   * Issues an ingest key. Without `key_sha256` the server makes the value and returns it once. With it, the
   * caller made the value and only its hash is registered — the way to create a server key whose value never
   * passes through an agent's conversation.
   */
  async createKey(accountId: string, input: PlayKeyInput): Promise<{ key: ReturnType<typeof playKeyView>; app_key: string; value?: string }> {
    const app = await this.findApp(accountId, input?.app_key);
    if (input.kind !== 'client' && input.kind !== 'server') fail('kind must be client or server');
    const channels = Array.isArray(input.channels) ? [...new Set(input.channels)] : [];
    if (channels.length === 0 || channels.some(channel => !(PLAY_CHANNELS as readonly string[]).includes(channel))) fail(`channels must be a non-empty list of ${PLAY_CHANNELS.join(', ')}`);
    const label = input.label === undefined ? '' : String(input.label).trim();
    if (label.length > 80) fail('label must be at most 80 characters');
    const marker = `pa_${input.kind === 'server' ? 's' : 'c'}_`;
    let value: string | undefined;
    let hash: string;
    let prefix: string;
    if (input.key_sha256 !== undefined) {
      if (typeof input.key_sha256 !== 'string' || !SHA256_RE.test(input.key_sha256)) fail('key_sha256 must be 64 lowercase hex characters');
      hash = input.key_sha256;
      prefix = typeof input.prefix === 'string' ? input.prefix : '';
      // The prefix is shown in lists, so it must not be able to carry the whole key.
      if (prefix && (!prefix.startsWith(marker) || prefix.length > PLAY_KEY_PREFIX_LENGTH || !/^[A-Za-z0-9_-]+$/.test(prefix))) fail(`prefix must be the first ${PLAY_KEY_PREFIX_LENGTH} characters or fewer of a ${marker} key`);
    } else {
      value = newPlayKey(input.kind);
      hash = hashPlayKey(value);
      prefix = value.slice(0, PLAY_KEY_PREFIX_LENGTH);
    }
    const repo = this.dataSource.getRepository(PlayIngestKey);
    if (await repo.findOneBy({ key_hash: hash })) throw new PlayInputError('That key is already registered', 409, 'key_exists');
    const saved = await repo.save(repo.create({ account_id: accountId, app_id: app.id, kind: input.kind, channels, key_hash: hash, prefix, label }));
    forgetPlayKeys();
    return { key: playKeyView(saved), app_key: app.app_key, ...(value ? { value } : {}) };
  }

  /**
   * Ends an ingest key: every batch that carries it is refused from now on (401). `prefix` is what the key
   * list shows; without one, or when it matches no single active key, nothing changes and the answer lists
   * the app's keys to choose from. A revoked key stays in the list and cannot be restored.
   */
  async revokeKey(accountId: string, input: { app_key?: string; prefix?: string }) {
    const app = await this.findApp(accountId, String(input?.app_key ?? ''));
    const repo = this.dataSource.getRepository(PlayIngestKey);
    const keys = await repo.find({ where: { app_id: app.id }, order: { created_at: 'ASC' } });
    const prefix = typeof input?.prefix === 'string' ? input.prefix.trim() : '';
    const matches = prefix ? keys.filter(key => !key.revoked_at && key.prefix === prefix) : [];
    if (matches.length !== 1) {
      return { app_key: app.app_key, revoked: null, reason: !prefix ? 'no_prefix' : matches.length === 0 ? 'no_active_key_with_that_prefix' : 'prefix_matches_several_keys', keys: keys.map(playKeyView) };
    }
    matches[0].revoked_at = new Date().toISOString();
    const saved = await repo.save(matches[0]);
    forgetPlayKeys();
    return { app_key: app.app_key, revoked: playKeyView(saved), keys: keys.map(key => playKeyView(key.id === saved.id ? saved : key)) };
  }

  /**
   * Replaces the app's section catalog with the one given (the file a game generates from its own data).
   * Old ids renamed by `aliases` keep counting under the new id; `dropped` in the answer lists ids that were
   * in the previous catalog and are now neither present, aliased nor retired.
   */
  async registerCatalog(accountId: string, appKey: string, catalog: unknown) {
    const app = await this.findApp(accountId, appKey);
    if (!isPlain(catalog)) return fail('catalog must be an object');
    if (catalog.schema !== 1) fail('catalog.schema must be 1');
    if (catalog.app !== undefined && catalog.app !== app.app_key) fail(`catalog.app is "${String(catalog.app).slice(0, 64)}" but this is ${app.app_key}`);

    const sections = listOf(catalog.sections, 'sections', CATALOG_LIMITS.sections).map((item, index) => {
      const where = `sections[${index}]`;
      const id = idOf(item.id, where);
      const lane = typeof item.lane === 'string' && (PLAY_LANES as readonly string[]).includes(item.lane) ? item.lane : fail(`${where}: lane must be one of ${PLAY_LANES.join(', ')}`);
      const kind = item.kind === undefined ? '' : (typeof item.kind === 'string' && /^[a-z][a-z0-9_]{0,23}$/.test(item.kind) ? item.kind : fail(`${where}: kind must be a short lowercase word`));
      const parent = item.parent === undefined || item.parent === null ? null : idOf(item.parent, `${where}.parent`);
      const order = item.order === undefined ? 0 : (Number.isInteger(item.order) && Math.abs(item.order as number) <= 1_000_000 ? item.order as number : fail(`${where}: order must be an integer`));
      const expect = item.expect_s === undefined || item.expect_s === null ? null
        : (Number.isInteger(item.expect_s) && (item.expect_s as number) > 0 && (item.expect_s as number) <= 1_000_000 ? item.expect_s as number : fail(`${where}: expect_s must be seconds, 1–1000000`));
      const since = item.since === undefined ? '' : (typeof item.since === 'string' && /^[0-9A-Za-z.+_-]{1,32}$/.test(item.since) ? item.since : fail(`${where}: since must be a version`));
      return { id, lane, kind, parent, order, expect, since, repeatable: item.repeatable === true, titles: titlesOf(item.title, where) };
    });
    const current = new Map(sections.map(section => [section.id, section]));
    if (current.size !== sections.length) fail('sections: every id must be unique');
    for (const section of sections) {
      if (section.parent === null) continue;
      const parent = current.get(section.parent);
      if (!parent) fail(`sections: parent "${section.parent}" of "${section.id}" is not in the catalog`);
      if (parent!.lane !== section.lane) fail(`sections: "${section.id}" and its parent "${section.parent}" are on different lanes`);
    }

    const aliasEntries = catalog.aliases === undefined || catalog.aliases === null ? [] : (isPlain(catalog.aliases) ? Object.entries(catalog.aliases) : fail('aliases must be an object of old id → new id'));
    if (aliasEntries.length > CATALOG_LIMITS.aliases) fail(`aliases: at most ${CATALOG_LIMITS.aliases} entries`);
    const aliases = aliasEntries.map(([from, to]) => {
      const oldId = idOf(from, 'aliases');
      const newId = idOf(to, `aliases.${oldId}`);
      if (current.has(oldId)) fail(`aliases: "${oldId}" is still a section; an alias is an id no longer in use`);
      if (!current.has(newId)) fail(`aliases: "${oldId}" points to "${newId}", which is not a section`);
      return { from: oldId, to: newId };
    });
    const aliased = new Set(aliases.map(alias => alias.from));
    const retired = listOf(catalog.retired, 'retired', CATALOG_LIMITS.retired).map((item, index) => {
      const id = idOf(item.id, `retired[${index}]`);
      if (current.has(id) || aliased.has(id)) fail(`retired: "${id}" is still a section or an alias`);
      const version = item.in === undefined ? '' : (typeof item.in === 'string' && /^[0-9A-Za-z.+_-]{1,32}$/.test(item.in) ? item.in : fail(`retired[${index}]: in must be a version`));
      return { id, version };
    });
    if (new Set(retired.map(item => item.id)).size !== retired.length) fail('retired: every id must be unique');

    const named = (name: 'steps' | 'fail_causes' | 'marks') => {
      const items = listOf(catalog[name], name, CATALOG_LIMITS[name]).map((item, index) => {
        const where = `${name}[${index}]`;
        const entry: Record<string, unknown> = { id: idOf(item.id, where) };
        const titles = titlesOf(item.title, where);
        if (titles) entry.title = titles;
        if (name === 'steps') {
          if (item.section !== undefined && item.section !== null) {
            const sectionId = idOf(item.section, `${where}.section`);
            if (!current.has(sectionId)) fail(`${where}: section "${sectionId}" is not in the catalog`);
            entry.section = sectionId;
          }
          if (item.order !== undefined) entry.order = Number.isInteger(item.order) ? item.order : fail(`${where}: order must be an integer`);
        }
        return entry;
      });
      if (new Set(items.map(item => item.id)).size !== items.length) fail(`${name}: every id must be unique`);
      return items;
    };
    const steps = named('steps');
    const failCauses = named('fail_causes');
    const marks = named('marks');
    const generatedFrom = Array.isArray(catalog.generated_from)
      ? catalog.generated_from.filter((item): item is string => typeof item === 'string').slice(0, 20).map(item => item.slice(0, 200)) : [];

    const base = { account_id: app.account_id, app_id: app.id };
    const now = new Date().toISOString();
    const dropped = await this.dataSource.transaction(async manager => {
      const before = await manager.find(PlaySection, { where: { app_id: app.id, source: 'catalog' }, select: ['section_id'] });
      const accounted = new Set([...current.keys(), ...aliased, ...retired.map(item => item.id)]);
      await manager.delete(PlaySection, { app_id: app.id });
      const rows = [
        ...sections.map(section => manager.create(PlaySection, {
          ...base, section_id: section.id, lane: section.lane, kind: section.kind, parent_id: section.parent, sort_order: section.order,
          titles: section.titles, expect_seconds: section.expect, repeatable: section.repeatable, since: section.since, source: 'catalog',
        })),
        ...aliases.map(alias => manager.create(PlaySection, { ...base, section_id: alias.from, lane: current.get(alias.to)!.lane, alias_of: alias.to, source: 'alias' })),
        ...retired.map(item => manager.create(PlaySection, { ...base, section_id: item.id, retired_in: item.version, source: 'retired' })),
      ];
      for (let offset = 0; offset < rows.length; offset += 200) await manager.save(rows.slice(offset, offset + 200));
      await manager.update(PlayApp, { id: app.id }, {
        catalog_extra: { steps, fail_causes: failCauses, marks, generated_from: generatedFrom }, catalog_at: now,
      });
      return before.map(row => row.section_id).filter(id => !accounted.has(id)).sort();
    });
    forgetPlayAliases(app.id);
    forgetPlayKeys();
    return {
      app_key: app.app_key, registered_at: now,
      sections: sections.length, aliases: aliases.length, retired: retired.length, steps: steps.length, fail_causes: failCauses.length, marks: marks.length,
      by_lane: Object.fromEntries(PLAY_LANES.map(lane => [lane, sections.filter(section => section.lane === lane).length])),
      dropped,
    };
  }
}
