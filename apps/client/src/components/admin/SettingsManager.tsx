import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../api';
import { useToast } from '../../contexts/ToastContext';
import { tokens, alpha } from '../../tokens';
import { Button, Input, Card } from '../common';

interface SettingRow {
  key: string;
  value: string;
  description: string;
  is_secret: boolean;
  updated_at: string | null;
}

const PROVIDER_OPTIONS = [
  { value: 'none', get label() { return translate('None (disabled)'); } },
  { value: 'openai', label: 'OpenAI' },
];

export default function SettingsManager() {
  useLocale();
  const { showToast } = useToast();
  const [settings, setSettings] = useState<SettingRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [formValues, setFormValues] = useState<Record<string, string>>({});

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api.getSettings();
      setSettings(list);
      const vals: Record<string, string> = {};
      list.forEach((s) => { vals[s.key] = s.value; });
      setFormValues(vals);
    } catch (err: any) {
      showToast(err?.message || translate('Failed to load settings'), 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const handleChange = (key: string, value: string) => {
    setFormValues((prev) => ({ ...prev, [key]: value }));
  };

  // Only what was changed here is saved. The list also holds defaults nobody ever stored: saving those would pin them, and a
  // later default of AWB would no longer arrive.
  const stored = new Map(settings.map((s) => [s.key, s.value]));
  const changes = Object.fromEntries(Object.entries(formValues).filter(([key, value]) => value !== (stored.get(key) ?? '')));
  const dirty = Object.keys(changes).length > 0;

  const handleSave = async () => {
    setSaving(true);
    try {
      await api.updateSettings(changes);
      showToast(translate('Settings saved.'), 'success');
      await loadSettings();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to save settings'), 'error');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div style={{ fontSize: '13px', color: tokens.colors.textSecondary, padding: 24 }}>{translate('Loading…')}</div>;
  }

  const embeddingEnabled = formValues['embedding.provider'] === 'openai';

  const labelStyle: React.CSSProperties = {
    fontSize: tokens.typography.fontSizeXs,
    fontWeight: tokens.typography.fontWeightSemibold,
    color: tokens.colors.textMuted,
    textTransform: 'uppercase',
    display: 'block',
    marginBottom: tokens.spacing.xs,
  };

  const hintStyle: React.CSSProperties = {
    fontSize: '11px',
    color: tokens.colors.textMuted,
    marginBottom: 4,
  };

  const selectStyle: React.CSSProperties = {
    width: '100%',
    background: tokens.colors.surface,
    border: `1px solid ${tokens.colors.border}`,
    borderRadius: tokens.radii.md,
    padding: '8px 10px',
    color: tokens.colors.textStrong,
    fontSize: '13px',
    fontFamily: 'inherit',
    boxSizing: 'border-box',
  };

  const secretInputStyle: React.CSSProperties = {
    width: '100%',
    background: tokens.colors.surface,
    border: `1px solid ${tokens.colors.border}`,
    borderRadius: tokens.radii.md,
    padding: '8px 10px',
    color: tokens.colors.textStrong,
    fontSize: '13px',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    boxSizing: 'border-box',
    outline: 'none',
  };

  function StatusDot({ enabled, enabledText, disabledText }: { enabled: boolean; enabledText: string; disabledText: string }) {
  useLocale();
    return (
      <div style={{
        marginTop: 16,
        padding: '10px 12px',
        borderRadius: tokens.radii.md,
        background: enabled ? `${alpha(tokens.colors.accent, 0x15)}` : `${alpha(tokens.colors.border, 0x40)}`,
        display: 'flex',
        alignItems: 'center',
        gap: 8,
      }}>
        <div style={{
          width: 8, height: 8, borderRadius: '50%',
          background: enabled ? tokens.colors.accent : tokens.colors.textMuted,
        }} />
        <span style={{ fontSize: '12px', color: enabled ? tokens.colors.accent : tokens.colors.textMuted }}>
          {enabled ? enabledText : disabledText}
        </span>
      </div>
    );
  }

  return (
    <div style={{ maxWidth: 640, display: 'flex', flexDirection: 'column', gap: 20 }}>

      {/* ─── Server address ─── */}
      <Card padding="20px">
        <div style={{ fontSize: '15px', fontWeight: 700, color: tokens.colors.textStrong, marginBottom: 4 }}>
          {translate('Server address')}</div>
        <div style={{ fontSize: '12px', color: tokens.colors.textSecondary, marginBottom: 20, lineHeight: 1.5 }}>
          {translate('Used for links in notifications and mail and for sign-in callbacks. AWB learns it from the address an admin opens it with; set it here only to override.')}</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <label style={labelStyle}>{translate('Address in use')}</label>
            <div style={hintStyle}>{formValues['server.public_url']?.trim() ? translate('Set below') : formValues['server.public_url_detected'] ? translate('Learned from an admin browser') : translate('Not known yet — it is learned the next time an admin opens AWB')}</div>
            <code style={{ fontSize: 12 }}>{formValues['server.public_url']?.trim() || formValues['server.public_url_detected'] || window.location.origin}</code>
          </div>
          <div>
            <label style={labelStyle}>{translate('Override address')}</label>
            <div style={hintStyle}>{translate('Leave empty to use the learned address. The AWB_PUBLIC_URL environment variable, when set on the server, takes precedence.')}</div>
            <Input
              value={formValues['server.public_url'] || ''}
              onChange={(e) => handleChange('server.public_url', e.target.value)}
              placeholder={formValues['server.public_url_detected'] || window.location.origin}
            />
          </div>
        </div>
      </Card>

      {/* ─── Business MCP clients ─── */}
      <Card padding="20px">
        <div style={{ fontSize: '15px', fontWeight: 700, color: tokens.colors.textStrong, marginBottom: 4 }}>
          {translate('Business MCP clients')}</div>
        <div style={{ fontSize: '12px', color: tokens.colors.textSecondary, marginBottom: 20, lineHeight: 1.5 }}>
          {translate('Northwest Registered Agent only lets its own listed apps sign in with the shared client. If Northwest issues an OAuth client to this AWB, enter it here. Redirect URI to register:')}{' '}
          <code style={{ fontSize: 11 }}>{(formValues['server.public_url']?.trim() || formValues['server.public_url_detected'] || window.location.origin).replace(/\/+$/, '')}/api/business-mcp/oauth/callback</code></div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <label style={labelStyle}>{translate('Northwest client ID')}</label>
            <Input
              value={formValues['business.mcp.northwest.client_id'] || ''}
              onChange={(e) => handleChange('business.mcp.northwest.client_id', e.target.value)}
            />
          </div>
          <div>
            <label style={labelStyle}>{translate('Client Secret')}</label>
            <div style={hintStyle}>{translate('Stored encrypted. Re-enter to rotate; masked on read.')}</div>
            <input
              type="password"
              value={formValues['business.mcp.northwest.client_secret'] || ''}
              onChange={(e) => handleChange('business.mcp.northwest.client_secret', e.target.value)}
              style={secretInputStyle}
            />
          </div>
        </div>
      </Card>

      {/* ─── Embedding Configuration ─── */}
      <Card padding="20px">
        <div style={{ fontSize: '15px', fontWeight: 700, color: tokens.colors.textStrong, marginBottom: 4 }}>
          {translate('Embedding Configuration')}</div>
        <div style={{ fontSize: '12px', color: tokens.colors.textSecondary, marginBottom: 20, lineHeight: 1.5 }}>
          {translate('Configure vector embedding for semantic resource search. When enabled, resources are automatically embedded and searchable via natural language queries through MCP.')}</div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <label style={labelStyle}>{translate('Provider')}</label>
            <div style={hintStyle}>{translate('Embedding provider (openai or none)')}</div>
            <select
              value={formValues['embedding.provider'] || 'none'}
              onChange={(e) => handleChange('embedding.provider', e.target.value)}
              style={selectStyle}
            >
              {PROVIDER_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </div>

          {embeddingEnabled && (
            <>
              <div>
                <label style={labelStyle}>{translate('API Key')}</label>
                <div style={hintStyle}>{translate('API key for the embedding provider')}</div>
                <input
                  type="password"
                  value={formValues['embedding.api_key'] || ''}
                  onChange={(e) => handleChange('embedding.api_key', e.target.value)}
                  placeholder="sk-..."
                  style={secretInputStyle}
                />
              </div>
              <Input
                label={translate('Model')}
                value={formValues['embedding.model'] || 'text-embedding-3-small'}
                onChange={(e) => handleChange('embedding.model', e.target.value)}
                placeholder="text-embedding-3-small"
              />
            </>
          )}
        </div>

        <StatusDot
          enabled={embeddingEnabled}
          enabledText="Vector search enabled — resources will be auto-embedded"
          disabledText="Vector search disabled — text search only"
        />
      </Card>

      {/* ─── MCP Configuration ─── */}
      <Card padding="20px">
        <div style={{ fontSize: '15px', fontWeight: 700, color: tokens.colors.textStrong, marginBottom: 4 }}>
          {translate('MCP Configuration')}</div>
        <div style={{ fontSize: '12px', color: tokens.colors.textSecondary, marginBottom: 20, lineHeight: 1.5 }}>
          {translate('Limits the active MCP session count. Once the cap is reached the oldest-idle session is evicted (LRU) so subagent fanout can\'t grow the in-memory store without bound. Idle sessions still expire after 10 minutes regardless of this setting.')}</div>

        <div>
          <label style={labelStyle}>{translate('Max concurrent sessions')}</label>
          <div style={hintStyle}>{settings.find((s) => s.key === 'mcp.max_sessions')?.description || ''}</div>
          <Input
            type="number"
            min={1}
            value={formValues['mcp.max_sessions'] || ''}
            onChange={(e) => handleChange('mcp.max_sessions', e.target.value)}
            placeholder="200"
          />
        </div>
      </Card>

      {/* ─── Google OAuth ─── */}
      <Card padding="20px">
        <div style={{ fontSize: '15px', fontWeight: 700, color: tokens.colors.textStrong, marginBottom: 4 }}>
          {"Google OAuth"}</div>
        <div style={{ fontSize: '12px', color: tokens.colors.textSecondary, marginBottom: 20, lineHeight: 1.5 }}>
          {translate('Adds a "Continue with Google" button to the login page alongside the existing email/password form. Create an OAuth 2.0 Client ID in Google Cloud Console and set the authorised redirect URI to')}{' '}
          <code style={{ fontSize: 11 }}>{window.location.origin}/api/auth/oauth/google/callback</code>{translate('. The client secret is stored encrypted.')}</div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <label style={labelStyle}>{translate('Enable Google Login')}</label>
            <div style={hintStyle}>{translate('Show "Continue with Google" on the sign-in page')}</div>
            <select
              value={formValues['oauth.google.enabled'] || 'false'}
              onChange={(e) => handleChange('oauth.google.enabled', e.target.value)}
              style={selectStyle}
            >
              <option value="false">{translate('Disabled')}</option>
              <option value="true">{translate('Enabled')}</option>
            </select>
          </div>

          <div>
            <label style={labelStyle}>{translate('Client ID')}</label>
            <div style={hintStyle}>{translate('Google OAuth 2.0 client ID (from Google Cloud Console)')}</div>
            <Input
              value={formValues['oauth.google.client_id'] || ''}
              onChange={(e) => handleChange('oauth.google.client_id', e.target.value)}
              placeholder={translate('123456789-abc.apps.googleusercontent.com')}
            />
          </div>

          <div>
            <label style={labelStyle}>{translate('Client Secret')}</label>
            <div style={hintStyle}>{translate('Stored encrypted. Re-enter to rotate; masked on read.')}</div>
            <input
              type="password"
              value={formValues['oauth.google.client_secret'] || ''}
              onChange={(e) => handleChange('oauth.google.client_secret', e.target.value)}
              placeholder="GOCSPX-…"
              style={secretInputStyle}
            />
          </div>
        </div>

        <StatusDot
          enabled={formValues['oauth.google.enabled'] === 'true'}
          enabledText="Google login enabled — button shown on login page"
          disabledText="Google login disabled"
        />
      </Card>

      {/* ─── Google contacts (docs/contacts.md) ─── */}
      <Card padding="20px">
        <div style={{ fontSize: '15px', fontWeight: 700, color: tokens.colors.textStrong, marginBottom: 4 }}>
          {translate('Google contacts')}</div>
        <div style={{ fontSize: '12px', color: tokens.colors.textSecondary, marginBottom: 20, lineHeight: 1.6 }}>
          {translate('Lets people import their Google contacts. This is a client of its own, apart from the Google login.')}
          <div style={{ marginTop: 6 }}>
            {translate('For your own Google account alone, Google’s setup for personal use is the quickest way. To connect several accounts, choose the user type “External” and the status “In production”.')}{' '}
            <a
              href="https://console.cloud.google.com/auth/overview/personal"
              target="_blank"
              rel="noreferrer"
              style={{ color: tokens.colors.info, fontWeight: 600 }}
            >
              {translate('Open Google’s setup for personal use')} ↗</a>
          </div>
          <div style={{ marginTop: 6 }}>{translate('Create a client of the type “Web application” with the address below as its redirect URI, and turn on the People API in the same project.')}</div>
          <code style={{ display: 'block', marginTop: 6, overflowWrap: 'anywhere', userSelect: 'all' }}>{window.location.origin}/api/contacts/google/callback</code></div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <label style={labelStyle} htmlFor="contacts-google-id">{translate('Google client ID')}</label>
            <Input
              id="contacts-google-id"
              value={formValues['contacts.google.client_id'] || ''}
              onChange={(e) => handleChange('contacts.google.client_id', e.target.value)}
              placeholder={translate('123456789-abc.apps.googleusercontent.com')}
              autoComplete="off"
            />
          </div>
          <div>
            <label style={labelStyle} htmlFor="contacts-google-secret">{translate('Google client secret')}</label>
            <div style={hintStyle}>{translate('Stored encrypted. Re-enter to rotate; masked on read.')}</div>
            <input
              id="contacts-google-secret"
              type="password"
              value={formValues['contacts.google.client_secret'] || ''}
              onChange={(e) => handleChange('contacts.google.client_secret', e.target.value)}
              placeholder="GOCSPX-…"
              autoComplete="off"
              style={secretInputStyle}
            />
          </div>
        </div>
      </Card>

      {/* ─── Save ─── */}
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button
          variant="primary"
          onClick={handleSave}
          disabled={!dirty || saving}
          loading={saving}
        >
          {translate('Save Settings')}</Button>
      </div>
    </div>
  );
}
