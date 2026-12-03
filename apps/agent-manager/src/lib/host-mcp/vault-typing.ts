// Types one login from the owner's personal vault into the window that has focus on this host.
//
// The agent never receives the secret. This process creates a one-use P-256 key, asks AWB to
// show the owner a request naming this host and the focused window, and waits. The owner picks
// the login in their vault page; the browser seals it for the one-use key, so AWB relays only
// ciphertext. The secret is decrypted here, typed into the same window that had focus when the
// request was made, and dropped.
//
// What this does not protect: once typed, the text is in an application the agent can drive.
// A password field masks it; a plain text field does not. The owner approves each use and sees
// the window title, and the tool refuses to type when that window cannot be brought back to
// the foreground.

import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CONFIG_PATH } from '../constants.js';
import { findBinary, hostPlatform, isWayland, runCommand, runOsascript, runPowerShell } from './platform.js';

const subtle = webcrypto.subtle;
const utf8 = new TextEncoder();

export type TypingField = 'username' | 'password' | 'username_password';
export interface TypingLogin { field: TypingField; username?: string; password?: string }
export type TypingStep = { text: string } | { key: 'tab' };

// ── Sealing ────────────────────────────────────────────────────────────────

export async function createTypingKey(): Promise<{ publicKey: string; privateKey: webcrypto.CryptoKey }> {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { publicKey: Buffer.from(await subtle.exportKey('spki', pair.publicKey)).toString('base64url'), privateKey: pair.privateKey };
}

/** Sealed = ephemeral P-256 point (65) ‖ IV (12) ‖ AES-256-GCM ciphertext and tag, base64url. */
export async function openSealedLogin(privateKey: webcrypto.CryptoKey, requestId: string, sealed: string): Promise<TypingLogin> {
  const bytes = Buffer.from(sealed, 'base64url');
  if (bytes.length < 65 + 12 + 16 || bytes.length > 4096) throw new Error('invalid sealed login');
  const peer = await subtle.importKey('raw', bytes.subarray(0, 65), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256);
  const material = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8.encode('awb-site-typing-v1:' + requestId) },
    material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plain = Buffer.from(await subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.subarray(65, 77), additionalData: utf8.encode(requestId) }, key, bytes.subarray(77)));
  try {
    const parsed = JSON.parse(plain.toString('utf8'));
    const field = (['username', 'password', 'username_password'] as const).find(value => value === parsed?.field);
    if (parsed?.v !== 1 || parsed.id !== requestId || !field) throw new Error('invalid sealed login');
    const text = (value: unknown) => {
      if (typeof value !== 'string' || !value || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('invalid sealed login');
      return value;
    };
    return {
      field,
      ...(field !== 'password' ? { username: text(parsed.username) } : {}),
      ...(field !== 'username' ? { password: text(parsed.password) } : {}),
    };
  } finally { plain.fill(0); }
}

export function typingSteps(login: TypingLogin): TypingStep[] {
  if (login.field === 'username') return [{ text: login.username! }];
  if (login.field === 'password') return [{ text: login.password! }];
  return [{ text: login.username! }, { key: 'tab' }, { text: login.password! }];
}

// ── Focused window and typing, per OS ──────────────────────────────────────

export interface FocusedWindow { handle: string; title: string }
export interface ScreenTyping {
  focused(): Promise<FocusedWindow>;
  /** Brings `window` back to the foreground and types only if it is the foreground window. */
  type(window: FocusedWindow, steps: TypingStep[]): Promise<void>;
}

const WIN_INPUT = String.raw`
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class AwbVaultTyping {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion U; }
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  public static string Title(IntPtr h) { var sb = new StringBuilder(1024); GetWindowText(h, sb, sb.Capacity); return sb.ToString(); }
  static void Key(ushort vk, ushort scan, uint flags) {
    var input = new INPUT[1];
    input[0].type = 1; input[0].U.ki.wVk = vk; input[0].U.ki.wScan = scan; input[0].U.ki.dwFlags = flags;
    if (SendInput(1, input, Marshal.SizeOf(typeof(INPUT))) != 1) throw new InvalidOperationException("input blocked");
  }
  // Characters go as Unicode events, so the keyboard layout and an active IME do not change them.
  public static void Text(string text) { foreach (char c in text) { Key(0, c, 0x0004); Key(0, c, 0x0006); Thread.Sleep(12); } }
  public static void Tab() { Key(0x09, 0, 0); Key(0x09, 0, 0x0002); Thread.Sleep(150); }
  public static bool Focus(IntPtr h) {
    if (!IsWindow(h)) return false;
    for (int i = 0; i < 3 && GetForegroundWindow() != h; i++) {
      if (IsIconic(h)) ShowWindowAsync(h, 9);
      // Windows lets a background process take the foreground only right after input: tap Alt on a retry.
      if (i > 0) { Key(0x12, 0, 0); Key(0x12, 0, 0x0002); }
      BringWindowToTop(h); SetForegroundWindow(h); Thread.Sleep(250);
    }
    return GetForegroundWindow() == h;
  }
}
"@
`;

const windows: ScreenTyping = {
  async focused() {
    const result = await runPowerShell(`${WIN_INPUT}
$h = [AwbVaultTyping]::GetForegroundWindow()
[pscustomobject]@{ handle = $h.ToInt64().ToString(); title = [AwbVaultTyping]::Title($h) } | ConvertTo-Json -Compress
`, { timeoutMs: 15_000 });
    const parsed = result.code === 0 ? JSON.parse(result.stdout.trim()) : null;
    if (!parsed || !/^[1-9]\d*$/.test(parsed.handle)) throw new Error('No focused window on this host desktop.');
    return { handle: parsed.handle, title: String(parsed.title || '') };
  },
  async type(window, steps) {
    if (!/^[1-9]\d*$/.test(window.handle)) throw new Error('invalid window');
    // The steps ride an environment variable of this one child: script text can be logged by PowerShell.
    const result = await runPowerShell(`${WIN_INPUT}
$ErrorActionPreference = 'Stop'
$steps = $env:AWB_VAULT_TYPING | ConvertFrom-Json
$env:AWB_VAULT_TYPING = ''
$h = [IntPtr]::new([long]${window.handle})
if (-not [AwbVaultTyping]::Focus($h)) { Write-Output 'focus'; exit 3 }
foreach ($step in $steps) {
  if ([AwbVaultTyping]::GetForegroundWindow() -ne $h) { Write-Output 'focus'; exit 3 }
  if ($step.key -eq 'tab') { [AwbVaultTyping]::Tab() } else { [AwbVaultTyping]::Text([string]$step.text) }
}
Write-Output 'typed'
`, { timeoutMs: 60_000, env: { AWB_VAULT_TYPING: JSON.stringify(steps) } });
    if (result.code === 3) throw new Error('The target window could not be brought to the foreground. Nothing more was typed.');
    if (result.code !== 0 || !result.stdout.includes('typed')) throw new Error('Typing failed on this host.');
  },
};

const mac: ScreenTyping = {
  async focused() {
    const result = await runOsascript([
      'tell application "System Events"',
      'set p to first application process whose frontmost is true',
      'set t to ""',
      'try',
      'set t to name of front window of p',
      'end try',
      'return (bundle identifier of p) & linefeed & (name of p) & linefeed & t',
      'end tell',
    ].join('\n'), { timeoutMs: 8000 });
    const [bundle, name, title] = result.stdout.split('\n').map(line => line.trim());
    if (result.code !== 0 || !bundle || !/^[\w.-]+$/.test(bundle)) throw new Error('No focused application. Grant Accessibility access to the agent manager.');
    return { handle: bundle, title: [name, title].filter(Boolean).join(' — ') };
  },
  async type(window, steps) {
    if (!/^[\w.-]+$/.test(window.handle)) throw new Error('invalid window');
    const lines = [`tell application id "${window.handle}" to activate`, 'delay 0.4'];
    steps.forEach((step, index) => {
      lines.push('tell application "System Events" to set frontId to bundle identifier of first application process whose frontmost is true');
      lines.push(`if frontId is not "${window.handle}" then error "focus"`);
      lines.push('key' in step
        ? 'tell application "System Events" to key code 48'
        : `tell application "System Events" to keystroke (system attribute "AWB_VAULT_TYPING_${index}")`);
      lines.push('delay 0.2');
    });
    const env: Record<string, string> = {};
    steps.forEach((step, index) => { if ('text' in step) env[`AWB_VAULT_TYPING_${index}`] = step.text; });
    const result = await runCommand('osascript', ['-e', lines.join('\n')], { timeoutMs: 60_000, env });
    if (result.code !== 0) {
      throw new Error(/focus/.test(result.stderr)
        ? 'The target application could not be brought to the foreground. Nothing more was typed.' : 'Typing failed on this host.');
    }
  },
};

const x11: ScreenTyping = {
  async focused() {
    if (!await findBinary(['xdotool'])) throw new Error('xdotool is not installed on this host.');
    const id = (await runCommand('xdotool', ['getactivewindow'], { timeoutMs: 5000 })).stdout.trim();
    if (!/^\d+$/.test(id)) throw new Error('No focused window on this host desktop.');
    const title = (await runCommand('xdotool', ['getwindowname', id], { timeoutMs: 5000 })).stdout.trim();
    return { handle: id, title };
  },
  async type(window, steps) {
    if (!/^\d+$/.test(window.handle)) throw new Error('invalid window');
    await runCommand('xdotool', ['windowactivate', '--sync', window.handle], { timeoutMs: 8000 });
    for (const step of steps) {
      if ((await runCommand('xdotool', ['getactivewindow'], { timeoutMs: 5000 })).stdout.trim() !== window.handle) {
        throw new Error('The target window could not be brought to the foreground. Nothing more was typed.');
      }
      const result = 'key' in step
        ? await runCommand('xdotool', ['key', '--clearmodifiers', 'Tab'], { timeoutMs: 5000 })
        : await runCommand('xdotool', ['type', '--clearmodifiers', '--delay', '20', '--file', '-'], { timeoutMs: 60_000, stdin: step.text });
      if (result.code !== 0) throw new Error('Typing failed on this host.');
    }
  },
};

export function screenTyping(): ScreenTyping {
  const platform = hostPlatform();
  if (platform === 'win32') return windows;
  if (platform === 'darwin') return mac;
  if (isWayland()) {
    const unsupported = async (): Promise<never> => {
      throw new Error('Vault typing needs to identify the focused window, which Wayland does not expose. Use an X11 session.');
    };
    return { focused: unsupported, type: unsupported };
  }
  return x11;
}

// ── AWB requests ───────────────────────────────────────────────────────────

export interface TypingTransport {
  post(path: string, body: object): Promise<{ status: number; data: any }>;
}

/** The manager's own host-bound key: the request is for this host's screen, whichever agent asks. */
export function managerTransport(configPath = process.env.AWB_HOST_MCP_CONFIG || CONFIG_PATH): TypingTransport {
  return {
    async post(path, body) {
      let config: { url?: unknown; apiKey?: unknown };
      try { config = JSON.parse(readFileSync(configPath, 'utf8')); }
      catch { throw new Error('Agent manager configuration is unavailable on this host.'); }
      if (typeof config.url !== 'string' || typeof config.apiKey !== 'string') throw new Error('Agent manager is not paired with AWB.');
      const response = await fetch(config.url.replace(/\/$/, '') + '/api/site-access/host' + path, {
        method: 'POST',
        headers: { 'X-Agent-Key': config.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      return { status: response.status, data: await response.json().catch(() => null) };
    },
  };
}

interface Waiting { privateKey: webcrypto.CryptoKey; window: FocusedWindow; expiresAt: number }
export type VaultTypeResult =
  | { status: 'waiting'; request_id: string; window_title: string; expires_at: string; next: string }
  | { status: 'typed'; field: TypingField; window_title: string }
  | { status: 'rejected' | 'expired' | 'failed' | 'unavailable'; reason: string };

export interface VaultTypeArgs { note?: string; request_id?: string; wait_seconds?: number }

export class VaultTyping {
  readonly #waiting = new Map<string, Waiting>();
  constructor(
    private readonly transport: TypingTransport = managerTransport(),
    private readonly screen: ScreenTyping = screenTyping(),
    private readonly pollMs = 2000,
  ) {}

  async run(args: VaultTypeArgs): Promise<VaultTypeResult> {
    const waitMs = Math.min(Math.max(args.wait_seconds ?? 45, 0), 240) * 1000;
    let id = args.request_id;
    if (id) {
      if (!this.#waiting.has(id)) return { status: 'failed', reason: 'Unknown or finished request_id. Start a new request.' };
    } else {
      let window: FocusedWindow;
      try { window = await this.screen.focused(); }
      catch (error: any) { return { status: 'unavailable', reason: String(error?.message || error) }; }
      const key = await createTypingKey();
      const asked = await this.transport.post('/typing', { hostKey: key.publicKey, windowTitle: window.title.slice(0, 1024), note: String(args.note || '').slice(0, 1024) });
      if (asked.status !== 201 || typeof asked.data?.id !== 'string') {
        return { status: 'unavailable', reason: asked.status === 403
          ? 'The owner has not enabled agent site access for this account, or this host key may not request it.'
          : `AWB did not accept the request (HTTP ${asked.status}).` };
      }
      id = asked.data.id as string;
      this.#waiting.set(id, { privateKey: key.privateKey, window, expiresAt: Date.parse(asked.data.expiresAt) || Date.now() + 5 * 60_000 });
    }
    const waiting = this.#waiting.get(id)!;
    const until = Date.now() + waitMs;
    for (;;) {
      const polled = await this.transport.post(`/typing/${id}/collect`, {});
      const status = polled.status === 201 || polled.status === 200 ? polled.data?.status : null;
      if (status === 'approved') {
        this.#waiting.delete(id);
        return this.#type(id, waiting, String(polled.data.sealed || ''));
      }
      if (status !== 'pending') {
        this.#waiting.delete(id);
        if (status === 'rejected') return { status: 'rejected', reason: 'The owner declined, or a newer request from this host replaced this one.' };
        if (status === 'expired') return { status: 'expired', reason: 'The owner did not approve in time. Ask them to open Agent site access, then request again.' };
        return { status: 'failed', reason: status ? `Request is ${status}.` : `AWB could not report the request (HTTP ${polled.status}).` };
      }
      if (Date.now() + this.pollMs > until || Date.now() > waiting.expiresAt) break;
      await new Promise(resolve => setTimeout(resolve, this.pollMs));
    }
    return {
      status: 'waiting', request_id: id, window_title: waiting.window.title, expires_at: new Date(waiting.expiresAt).toISOString(),
      next: 'Not approved yet. Tell the owner to approve it in Settings → Agent site access, then call vault_type again with this request_id. Do not change the focused field.',
    };
  }

  async #type(id: string, waiting: Waiting, sealed: string): Promise<VaultTypeResult> {
    let outcome: 'success' | 'failed' = 'failed';
    let result: VaultTypeResult;
    try {
      const login = await openSealedLogin(waiting.privateKey, id, sealed);
      await this.screen.type(waiting.window, typingSteps(login));
      outcome = 'success';
      result = { status: 'typed', field: login.field, window_title: waiting.window.title };
    } catch (error: any) {
      const message = String(error?.message || '');
      // Only this module's own fixed messages are passed on; anything else stays generic.
      result = { status: 'failed', reason: /foreground|Typing failed/.test(message) ? message : 'The approved login could not be typed.' };
    }
    await this.transport.post(`/typing/${id}/result`, { outcome }).catch(() => undefined);
    return result;
  }
}
