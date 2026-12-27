// 디자인 토큰 명도 대비 순수 테스트 — F2-5 (ticket 10987a81) 접근성 심화 (e).
//
// jsdom/axe 의 color-contrast 룰은 실제 레이어링/알파 합성을 못 봐 신뢰 불가하므로,
// 토큰 팔레트의 전경/배경 조합 WCAG 2.1 대비를 정적 수식으로 계산해 고정한다. 회귀로
// 누군가 텍스트/서피스 색을 어둡게 바꾸면(대비 붕괴) 이 테스트가 즉시 잡는다.
// react/DOM 불필요 — 순수 함수만 검증(board memory: client 로직 DI-extract node:test).
//
// 실행:  node --import tsx --test apps/client/test/contrast.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseHex,
  relativeLuminance,
  contrastRatio,
  meetsAA,
  AA_NORMAL,
  AA_LARGE,
} from '../src/utils/contrast.ts';
import { CATEGORICAL, PALETTES, WORKSPACE_ACCENTS, WORKSPACE_SURFACES } from '../src/design/palette.ts';

// tokens.colors are CSS variable references now (light/dark × workspace), so the
// contrast contract is checked on the palette that generates those variables:
// both themes, the base surfaces and every workspace's own surfaces/accent
// (docs/app-modes.md "디자인 시스템").
const THEMES = ['dark', 'light'];
const WORKSPACES = Object.keys(WORKSPACE_ACCENTS);
function* palettes() {
  for (const theme of THEMES) {
    for (const ws of [null, ...WORKSPACES]) {
      yield { tag: `${theme}/${ws ?? 'base'}`, theme, ws, c: { ...PALETTES[theme], ...((ws && WORKSPACE_SURFACES[ws]?.[theme]) || {}) } };
    }
  }
}
const SURFACES = ['surface', 'surfaceCard', 'surfaceHover'];
const ratio = (fg, bg) => contrastRatio(fg, bg).toFixed(2);

// ─── 순수 수식 정확성 ────────────────────────────────────────────────────────
test('relativeLuminance: 검정=0, 흰색=1 (경계값)', () => {
  assert.equal(relativeLuminance('#000000'), 0);
  assert.equal(relativeLuminance('#ffffff'), 1);
});

test('contrastRatio: 흑백 최대 대비 21:1, 순서 무관(대칭)', () => {
  assert.ok(Math.abs(contrastRatio('#000000', '#ffffff') - 21) < 1e-9);
  assert.equal(contrastRatio('#f1f5f9', '#0f172a'), contrastRatio('#0f172a', '#f1f5f9'));
  assert.equal(contrastRatio('#abcdef', '#abcdef'), 1); // 동일색 = 1:1
});

test('parseHex: 3자리 shorthand 확장 + 불투명 hex 만 허용(rgba 거부)', () => {
  assert.deepEqual(parseHex('#fff'), [255, 255, 255]);
  assert.deepEqual(parseHex('#000'), [0, 0, 0]);
  assert.deepEqual(parseHex('#6366f1'), [99, 102, 241]);
  assert.throws(() => parseHex('rgba(0,0,0,0.6)'), /대비 계산: 불투명 6자리 hex/);
  assert.throws(() => parseHex('#12'), /hex/);
});

test('meetsAA: 임계 상수(4.5 일반 / 3.0 큰텍스트·UI)', () => {
  assert.equal(AA_NORMAL, 4.5);
  assert.equal(AA_LARGE, 3);
  assert.equal(meetsAA('#ffffff', '#000000'), true);
  assert.equal(meetsAA('#777777', '#808080'), false); // 저대비 → 실패
  assert.equal(meetsAA('#767676', '#ffffff'), true); // 정확히 4.5 부근 경계 통과
});

// ─── 본문 텍스트: 두 테마 · 모든 작업 공간 서피스 위에서 AA 일반(4.5:1) ─────
test('본문 텍스트(primary/strong/secondary/muted/disabled)는 모든 서피스 위 AA 일반 통과', () => {
  for (const { tag, c } of palettes()) {
    for (const bg of [...SURFACES, 'surfaceSubtle']) {
      for (const fg of ['textPrimary', 'textStrong', 'textSecondary', 'textMuted', 'textDisabled']) {
        assert.ok(meetsAA(c[fg], c[bg]), `${tag} ${fg}/${bg} = ${ratio(c[fg], c[bg])} (<4.5)`);
      }
    }
  }
});

// ─── 상태 강조 텍스트색은 서피스 위 AA 일반 ──────────────────────────────────
test('상태 강조 텍스트색(success/danger/warning/info/update)은 서피스 위 AA 일반', () => {
  for (const { tag, c } of palettes()) {
    for (const bg of SURFACES) {
      for (const fg of ['success', 'successLight', 'danger', 'dangerMid', 'dangerLight', 'warning', 'warningLight', 'info', 'infoLight', 'update']) {
        assert.ok(meetsAA(c[fg], c[bg]), `${tag} ${fg}/${bg} = ${ratio(c[fg], c[bg])}`);
      }
    }
  }
});

// ─── 상태 칩·배너 배경(*Bg) 위의 글자는 AA 일반 ─────────────────────────────
// *Bg 는 칩/배너의 옅은(라이트) 또는 깊은(다크) 틴트다. 그 위 글자는 같은 계열의
// 상태색이나 본문색이다 — 화면에서 실제로 쓰는 조합(SessionTranscript 상태 칩,
// Sessions CLI 배지, Badge, CommentList, activity 등)을 그대로 적는다.
const ON_TINT = {
  successBg: ['successLight', 'successPale', 'textPrimary'],
  dangerBg: ['dangerLight', 'textPrimary', 'textSecondary'],
  warningBg: ['warningLight', 'warning', 'textPrimary', 'textStrong'],
  badgeAgentBg: ['accentSubtle', 'accentLight', 'textPrimary', 'textSecondary'],
  badgeUserBg: ['infoLight', 'textPrimary'],
  badgeSystemBg: ['badgeSystemText'],
  badgeSystemSurface: ['badgeSystemText'],
};
test('상태 칩·배너 배경(*Bg) 위의 상태색·본문 글자는 두 테마 · 모든 작업 공간에서 AA 일반', () => {
  for (const { tag, theme, ws, c } of palettes()) {
    // 작업 공간은 accentSubtle/accentLight 를 자기 accentText 로 바꾼다 (palette.ts accentDeclarations).
    const a = ws ? WORKSPACE_ACCENTS[ws][theme] : WORKSPACE_ACCENTS.dev[theme];
    const colors = { ...c, accentSubtle: a.accentText, accentLight: a.accentText };
    for (const [bg, fgs] of Object.entries(ON_TINT)) {
      for (const fg of fgs) {
        assert.ok(meetsAA(colors[fg], colors[bg]), `${tag} ${fg}/${bg} = ${ratio(colors[fg], colors[bg])}`);
      }
    }
  }
});

test('라이트 테마의 *Bg 는 옅은 틴트다 — 흰 글자를 얹는 채움색으로 쓰지 않는다', () => {
  for (const bg of Object.keys(ON_TINT)) {
    assert.ok(relativeLuminance(PALETTES.light[bg]) > 0.6, `light ${bg} ${PALETTES.light[bg]} is not a pale tint`);
    assert.ok(!meetsAA('#ffffff', PALETTES.light[bg], true), `light ${bg} should not carry white text`);
  }
});

// ─── 작업 공간 accent: 채움 버튼 라벨 AA 일반, 링크 텍스트 AA 일반, 포커스 링 3:1 ─
test('작업 공간 accent 는 흰 라벨 · 링크 텍스트 AA 일반, 포커스 링은 UI 대비(3:1) 이상', () => {
  for (const { tag, theme, ws, c } of palettes()) {
    if (!ws) continue;
    const a = WORKSPACE_ACCENTS[ws][theme];
    assert.ok(meetsAA('#ffffff', a.accent), `${tag} white/accent = ${ratio('#ffffff', a.accent)}`);
    for (const bg of SURFACES) {
      assert.ok(meetsAA(a.accentText, c[bg]), `${tag} accentText/${bg} = ${ratio(a.accentText, c[bg])}`);
      assert.ok(meetsAA(a.focusRing, c[bg], true), `${tag} focus/${bg} = ${ratio(a.focusRing, c[bg])}`);
    }
  }
});

test('요청된 작업 공간 accent 값을 그대로 쓴다 (Dev cobalt · Business teal · Inventory amber · Health raspberry · Automation indigo)', () => {
  assert.equal(WORKSPACE_ACCENTS.dev.light.accent.toLowerCase(), '#2457d6');
  assert.equal(WORKSPACE_ACCENTS.business.light.accent.toLowerCase(), '#08796b');
  assert.equal(WORKSPACE_ACCENTS.inventory.light.accent.toLowerCase(), '#9a5400');
  assert.equal(WORKSPACE_ACCENTS.automation.light.accent.toLowerCase(), '#5a46be');
  assert.equal(WORKSPACE_ACCENTS.wellness.light.accent.toLowerCase(), '#a3287c');
  // Inventory amber is an accent, never the warning colour; Health raspberry is never the danger colour.
  for (const theme of THEMES) {
    assert.notEqual(WORKSPACE_ACCENTS.inventory[theme].accent.toLowerCase(), PALETTES[theme].warning.toLowerCase());
    for (const key of ['danger', 'dangerMid', 'dangerLight']) assert.notEqual(WORKSPACE_ACCENTS.wellness[theme].accent.toLowerCase(), PALETTES[theme][key].toLowerCase());
  }
});

// ─── 범주색(단계/라벨)은 글자로도 쓰이므로 서피스 위 AA 일반 ─────────────────
test('범주색 --awb-cat-1..7 은 두 테마의 모든 서피스 위 AA 일반', () => {
  for (const { tag, theme, c } of palettes()) {
    assert.equal(CATEGORICAL[theme].length, 7);
    for (const fg of CATEGORICAL[theme]) {
      for (const bg of SURFACES) assert.ok(meetsAA(fg, c[bg]), `${tag} ${fg}/${bg} = ${ratio(fg, c[bg])}`);
    }
  }
});
