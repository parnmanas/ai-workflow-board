import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import LanguageSelect from './LanguageSelect';
import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { api } from '../api';
import { getServerUrl } from '../serverConfig';
import { isAndroidApp, startNativeGoogleLogin } from '../native/androidBridge';
import { tokens } from '../tokens';
import ServerConfigField from './ServerConfigField';

function ServerConnectDetails() {
  useLocale();
  return (
    <details style={{ marginTop: 20 }}>
      <summary style={{
        fontSize: 12, color: tokens.colors.textMuted, cursor: 'pointer',
        fontWeight: 600,
      }}>
        {translate('다른 서버에 연결')}</summary>
      <div style={{ marginTop: 10 }}>
        <ServerConfigField />
      </div>
    </details>
  );
}

type Mode = 'login' | 'setup' | 'register';

export default function LoginPage() {
  useLocale();
  const { login, setup, needsSetup, userStatus, availableAccounts } = useAuth();
  const [mode, setMode] = useState<Mode>(needsSetup ? 'setup' : 'login');
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [loading, setLoading] = useState(false);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const tokenConsumedRef = useRef(false);

  // Handle OAuth callback: #token= stores session (the browser sends that part to no server), ?oauth_error= shows error
  useEffect(() => {
    if (tokenConsumedRef.current) return;
    const params = new URLSearchParams(window.location.search);
    const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
    const oauthError = params.get('oauth_error');
    if (token) {
      tokenConsumedRef.current = true;
      localStorage.setItem('auth_token', token);
      // Drop the token from the address and reload so AuthContext picks it up
      window.location.replace(window.location.pathname);
    } else if (oauthError) {
      tokenConsumedRef.current = true;
      setError(decodeURIComponent(oauthError).replace(/_/g, ' '));
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, []);

  // Fetch Google OAuth config (PWA 커스텀 서버 대응 — same-origin 고정 금지)
  useEffect(() => {
    fetch(getServerUrl('/api/auth/oauth/config'))
      .then(r => r.json())
      .then((data: any) => setGoogleEnabled(!!data?.google?.enabled))
      .catch(() => setGoogleEnabled(false));
  }, []);

  // Show pending approval screen
  if (userStatus === 'pending') {
    return (
      <div style={{
        minHeight: '100vh',
        background: tokens.gradients.surfacePage,
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
      }}>
        <div style={{
          width: '100%', maxWidth: 400, background: tokens.colors.surfaceCard, borderRadius: 16,
          border: `1px solid ${tokens.colors.border}`, boxShadow: tokens.shadows.overlay, padding: 32,
          textAlign: 'center',
        }}>
          <div style={{
            width: 56, height: 56, borderRadius: 14,
            background: tokens.gradients.warning,
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            fontSize: '28px', fontWeight: 700, color: 'white', marginBottom: 16,
          }}>?</div>
          <h1 style={{ fontSize: '20px', fontWeight: 700, color: tokens.colors.textPrimary, marginBottom: 8 }}>
            {translate('Awaiting Approval')}</h1>
          <p style={{ fontSize: '14px', color: tokens.colors.textSecondary, lineHeight: 1.6, marginBottom: 24 }}>
            {translate('Your account is awaiting admin approval. Please refresh to check status.')}</p>
          <button
            onClick={() => window.location.reload()}
            style={{
              padding: '10px 24px', background: tokens.colors.accent, color: 'white',
              border: 'none', borderRadius: tokens.radii.lg, fontSize: '14px', fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {translate('Refresh')}</button>
        </div>
      </div>
    );
  }

  // Active sign-in without an ownership account: allow provisioning to finish.
  if (userStatus === 'active' && availableAccounts.length === 0) {
    return (
      <div style={{
        minHeight: '100vh',
        background: tokens.gradients.surfacePage,
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
      }}>
        <div style={{
          width: '100%', maxWidth: 400, background: tokens.colors.surfaceCard, borderRadius: 16,
          border: `1px solid ${tokens.colors.border}`, boxShadow: tokens.shadows.overlay, padding: 32,
          textAlign: 'center',
        }}>
          <div style={{
            width: 56, height: 56, borderRadius: 14,
            background: tokens.gradients.accent,
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            fontSize: '28px', fontWeight: 700, color: 'white', marginBottom: 16,
          }}>{translate('W')}</div>
          <h1 style={{ fontSize: '20px', fontWeight: 700, color: tokens.colors.textPrimary, marginBottom: 8 }}>
            {translate('Account Approved')}</h1>
          <p style={{ fontSize: '14px', color: tokens.colors.textSecondary, lineHeight: 1.6, marginBottom: 24 }}>
            {translate('Your sign-in is approved. Access is being prepared. Please refresh to continue.')}</p>
          <button
            onClick={() => window.location.reload()}
            style={{
              padding: '10px 24px', background: tokens.colors.accent, color: 'white',
              border: 'none', borderRadius: tokens.radii.lg, fontSize: '14px', fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {translate('Refresh')}</button>
        </div>
      </div>
    );
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    setLoading(true);

    try {
      if (mode === 'setup') {
        if (!form.name.trim() || !form.email.trim() || !form.password.trim()) {
          setError(translate('All fields are required'));
          setLoading(false);
          return;
        }
        await setup(form.name, form.email, form.password);
      } else if (mode === 'register') {
        if (!form.name.trim() || !form.email.trim() || !form.password.trim()) {
          setError(translate('All fields are required'));
          setLoading(false);
          return;
        }
        if (form.password.length < 4) {
          setError(translate('Password must be at least 4 characters'));
          setLoading(false);
          return;
        }
        const result = await api.register(form.name, form.email, form.password);
        setSuccess(result.message);
        setForm({ name: '', email: '', password: '' });
      } else {
        if (!form.email.trim() || !form.password.trim()) {
          setError(translate('Email and password are required'));
          setLoading(false);
          return;
        }
        await login(form.email, form.password);
      }
    } catch (err: any) {
      setError(err.message || translate('Authentication failed'));
    } finally {
      setLoading(false);
    }
  };

  const switchMode = (newMode: Mode) => {
    setMode(newMode);
    setError('');
    setSuccess('');
    setForm({ name: '', email: '', password: '' });
  };

  const showNameField = mode === 'setup' || mode === 'register';

  return (
    <div style={{
      minHeight: '100vh',
      background: tokens.gradients.surfacePage,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 20,
    }}>
      <div style={{
        width: '100%',
        maxWidth: 400,
        background: tokens.colors.surfaceCard,
        borderRadius: 16,
        border: `1px solid ${tokens.colors.border}`,
        boxShadow: tokens.shadows.overlay,
        padding: 32,
      }}>
        <div style={{ marginBottom: 24 }}><LanguageSelect /></div>
        {/* Logo */}
        <div style={{ textAlign: 'center', marginBottom: 32 }}>
          <div style={{
            width: 56, height: 56, borderRadius: 14,
            background: tokens.gradients.accent,
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            fontSize: '28px', fontWeight: 700, color: 'white',
            marginBottom: 16,
          }}>{translate('W')}</div>
          <h1 style={{ fontSize: '22px', fontWeight: 700, color: tokens.colors.textPrimary, marginBottom: 4 }}>
            {mode === 'setup' ? translate('Initial Setup') : mode === 'register' ? translate('Create Account') : translate('Welcome Back')}
          </h1>
          <p style={{ fontSize: '13px', color: tokens.colors.textMuted }}>
            {mode === 'setup'
              ? translate('Create your admin account to get started')
              : mode === 'register'
                ? translate('Register and wait for admin approval')
                : translate('Sign in to continue')}
          </p>
        </div>

        {/* Setup Banner */}
        {mode === 'setup' && (
          <div style={{
            background: '#6366f110',
            border: '1px solid #6366f130',
            borderRadius: tokens.radii.lg,
            padding: '10px 14px',
            marginBottom: 20,
            fontSize: '12px',
            color: tokens.colors.accentSubtle,
            lineHeight: 1.5,
          }}>
            {translate('First time setup. Create an admin account with full access to manage the system.')}</div>
        )}

        {/* Success */}
        {success && (
          <div style={{
            background: '#065f4620',
            border: '1px solid #065f4650',
            borderRadius: tokens.radii.lg,
            padding: '10px 14px',
            marginBottom: 16,
            fontSize: '12px',
            color: tokens.colors.successPale,
            lineHeight: 1.5,
          }}>
            {success}
          </div>
        )}

        {/* Error */}
        {error && (
          <div style={{
            background: '#7f1d1d20',
            border: '1px solid #7f1d1d50',
            borderRadius: tokens.radii.lg,
            padding: '10px 14px',
            marginBottom: 16,
            fontSize: '12px',
            color: tokens.colors.dangerLight,
          }}>{error}</div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {showNameField && (
            <div>
              <label style={{
                fontSize: '11px', color: tokens.colors.textMuted, fontWeight: 600,
                textTransform: 'uppercase', display: 'block', marginBottom: 6,
              }}>{translate('Name')}</label>
              <input
                type="text"
                value={form.name}
                onChange={e => setForm({ ...form, name: e.target.value })}
                placeholder={mode === 'setup' ? translate('Admin Name') : translate('Your Name')}
                autoComplete="name"
                style={{
                  width: '100%', padding: '10px 14px', background: tokens.colors.surface,
                  border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.lg, color: tokens.colors.textStrong,
                  fontSize: '14px', outline: 'none', boxSizing: 'border-box',
                }}
              />
            </div>
          )}

          <div>
            <label style={{
              fontSize: '11px', color: tokens.colors.textMuted, fontWeight: 600,
              textTransform: 'uppercase', display: 'block', marginBottom: 6,
            }}>{translate('Email')}</label>
            <input
              type="email"
              value={form.email}
              onChange={e => setForm({ ...form, email: e.target.value })}
              placeholder="email@example.com"
              autoComplete="email"
              autoFocus
              style={{
                width: '100%', padding: '10px 14px', background: tokens.colors.surface,
                border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.lg, color: tokens.colors.textStrong,
                fontSize: '14px', outline: 'none', boxSizing: 'border-box',
              }}
            />
          </div>

          <div>
            <label style={{
              fontSize: '11px', color: tokens.colors.textMuted, fontWeight: 600,
              textTransform: 'uppercase', display: 'block', marginBottom: 6,
            }}>{translate('Password')}</label>
            <input
              type="password"
              value={form.password}
              onChange={e => setForm({ ...form, password: e.target.value })}
              placeholder={mode === 'login' ? translate('Enter password') : translate('Min 4 characters')}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              style={{
                width: '100%', padding: '10px 14px', background: tokens.colors.surface,
                border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.lg, color: tokens.colors.textStrong,
                fontSize: '14px', outline: 'none', boxSizing: 'border-box',
              }}
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            style={{
              width: '100%', padding: '12px',
              background: loading ? tokens.colors.accent : mode === 'register' ? tokens.colors.successDark : tokens.colors.accent,
              color: 'white', border: 'none', borderRadius: tokens.radii.lg, fontSize: '14px',
              fontWeight: 600, cursor: loading ? 'not-allowed' : 'pointer',
              opacity: loading ? 0.7 : 1, transition: 'all 0.2s',
              marginTop: 4,
            }}
          >
            {loading
              ? translate('Please wait...')
              : mode === 'setup'
                ? translate('Create Admin Account')
                : mode === 'register'
                  ? translate('Register')
                  : translate('Sign In')}
          </button>
        </form>

        {/* Google OAuth — login mode only */}
        {mode === 'login' && googleEnabled && (
          <div style={{ marginTop: 12 }}>
            <div style={{
              display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12,
            }}>
              <div style={{ flex: 1, height: 1, background: tokens.colors.border }} />
              <span style={{ fontSize: 11, color: tokens.colors.textMuted, whiteSpace: 'nowrap' }}>{translate('or')}</span>
              <div style={{ flex: 1, height: 1, background: tokens.colors.border }} />
            </div>
            <a
              href={getServerUrl('/api/auth/oauth/google/start')}
              onClick={(e) => {
                // Android 앱: Google 은 WebView 안 로그인을 막는다 — 앱이 시스템 브라우저로 로그인하고 돌아온다.
                if (!isAndroidApp()) return;
                e.preventDefault();
                startNativeGoogleLogin();
              }}
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10,
                width: '100%', padding: '11px 14px',
                background: tokens.colors.surface,
                border: `1px solid ${tokens.colors.border}`,
                borderRadius: tokens.radii.lg,
                color: tokens.colors.textStrong,
                fontSize: 14, fontWeight: 600,
                textDecoration: 'none',
                boxSizing: 'border-box',
                transition: 'border-color 0.15s',
              }}
              onMouseEnter={e => (e.currentTarget.style.borderColor = tokens.colors.borderStrong)}
              onMouseLeave={e => (e.currentTarget.style.borderColor = tokens.colors.border)}
            >
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                <path fill="#4285F4" d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844c-.209 1.125-.843 2.078-1.796 2.717v2.258h2.908c1.702-1.567 2.684-3.875 2.684-6.615z"/>
                <path fill="#34A853" d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z"/>
                <path fill="#FBBC05" d="M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.042l3.007-2.332z"/>
                <path fill="#EA4335" d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58z"/>
              </svg>
              {translate('Continue with Google')}</a>
          </div>
        )}

        {/* Toggle between login and register */}
        {mode !== 'setup' && (
          <div style={{ textAlign: 'center', marginTop: 20 }}>
            <span style={{ fontSize: '13px', color: tokens.colors.textMuted }}>
              {mode === 'login' ? translate('Don\'t have an account? ') : translate('Already have an account? ')}
            </span>
            <button
              onClick={() => switchMode(mode === 'login' ? 'register' : 'login')}
              style={{
                background: 'none', border: 'none', color: tokens.colors.accentMid,
                fontSize: '13px', fontWeight: 600, cursor: 'pointer',
                textDecoration: 'underline', padding: 0,
              }}
            >
              {mode === 'login' ? translate('Register') : translate('Sign In')}
            </button>
          </div>
        )}

        {/* PWA: 다른 AWB 서버를 바라볼 때만 펼친다 — 기본은 same-origin.
            Android 앱에서는 앱이 서버 주소를 쥐고 있어 "다른 서버에 연결" 버튼이 앱의 연결 화면을 연다. */}
        <ServerConnectDetails />
      </div>
    </div>
  );
}
