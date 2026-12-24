// Fake play sessions from a seed (docs/play-analytics.md "검증"). The same seed always gives the same scenario,
// in the format scenario.mjs expands into wire batches.
//
//   node test/play-analytics/fake-sessions.mjs --seed 7 --installs 200 > /tmp/scenario.json
//
// The rules are deliberately simple and stated here, so a reader can predict the shape of the result:
//   - 70% of installs are people on release 1.0.0, 10% people on playtest 1.1.0, 10% team machines on dev,
//     10% agents on dev (team machine). OS: windows 60%, linux 25%, macos 15%.
//   - An install first plays on a uniformly chosen day 0–6, then comes back on each later day with p = 0.35.
//   - On a day it plays, it has 1 session (75%) or 2 (25%).
//   - Active seconds are log-uniform between 20 s and 3 h; idle is 0–20% of active.
//   - Ends: menu_quit 55%, window_close 25%, crash 8%, abnormal 7%, timeout 5%.
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** mulberry32 — small, well-known, and the same on every platform. */
export function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (random, table) => {
  let roll = random();
  for (const [value, share] of table) { if (roll < share) return value; roll -= share; }
  return table[table.length - 1][0];
};

export function fakeScenario({ seed = 1, installs = 100 } = {}) {
  const random = rng(seed);
  const scenario = { about: `fake sessions, seed ${seed}, ${installs} installs`, installs: {}, sessions: [] };
  for (let index = 0; index < installs; index += 1) {
    const name = `i${String(index).padStart(5, '0')}`;
    const kind = pick(random, [['player', 0.7], ['tester', 0.1], ['team', 0.1], ['agent', 0.1]]);
    scenario.installs[name] = {
      os: pick(random, [['windows', 0.6], ['linux', 0.25], ['macos', 0.15]]),
      tz_min: pick(random, [[540, 0.5], [0, 0.2], [-300, 0.15], [-480, 0.15]]),
      actor: kind === 'agent' ? 'agent' : 'human', internal: kind === 'team' || kind === 'agent',
      channel: kind === 'player' ? 'release' : kind === 'tester' ? 'playtest' : 'dev',
      version: kind === 'player' ? '1.0.0' : '1.1.0',
    };
    const firstDay = Math.floor(random() * 7);
    let n = 0;
    for (let day = firstDay; day <= 6; day += 1) {
      if (day !== firstDay && random() >= 0.35) continue;
      const count = random() < 0.75 ? 1 : 2;
      for (let slot = 0; slot < count; slot += 1) {
        n += 1;
        const active = Math.round(20 * Math.pow(540, random()));
        const idle = Math.round(active * 0.2 * random());
        const end = pick(random, [['menu_quit', 0.55], ['window_close', 0.25], ['crash', 0.08], ['abnormal', 0.07], ['timeout', 0.05]]);
        // Two sessions of a day sit in the morning and the evening, far enough apart never to overlap.
        const hour = slot === 0 ? 6 + Math.floor(random() * 4) : 15 + Math.floor(random() * 4);
        scenario.sessions.push({
          id: `${name}-${n}`, install: name, n, day, local: `${String(hour).padStart(2, '0')}:${String(Math.floor(random() * 60)).padStart(2, '0')}`,
          active_s: active, idle_s: end === 'timeout' ? idle + 1800 : idle, bg_s: 0, pause_s: 0, end,
        });
      }
    }
  }
  return scenario;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = name => { const at = process.argv.indexOf(`--${name}`); return at === -1 ? undefined : Number(process.argv[at + 1]); };
  process.stdout.write(`${JSON.stringify(fakeScenario({ seed: arg('seed') ?? 1, installs: arg('installs') ?? 100 }), null, 2)}\n`);
}
