import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: !process.env.PLAYWRIGHT_TEST_MATCH || process.env.PLAYWRIGHT_TEST_MATCH === 'responsive-layout.e2e.mjs'
    ? ['responsive-layout.e2e.mjs', 'session-cleanup.e2e.mjs', 'session-usage-limits.e2e.mjs', 'session-history-paging.e2e.mjs', 'session-questions.e2e.mjs', 'chat-agent-settings.e2e.mjs', 'business-header.e2e.mjs', 'business-operating-company.e2e.mjs', 'markdown-rendering.e2e.mjs', 'i18n.e2e.mjs', 'site-access.e2e.mjs', 'vault-otp-proposal.e2e.mjs', 'vault-payment.e2e.mjs', 'qa-projects.e2e.mjs', 'qa-roles.e2e.mjs', 'inspection-responsive.e2e.mjs', 'voice-assistant.e2e.mjs', 'app-modes.e2e.mjs', 'inventory.e2e.mjs', 'camera.e2e.mjs', 'session-model.e2e.mjs']
    : process.env.PLAYWRIGHT_TEST_MATCH === 'ontology-graph.e2e.mjs'
      ? ['ontology-graph.e2e.mjs', 'play-analytics.e2e.mjs', 'login-address.e2e.mjs', 'memo.e2e.mjs', 'tags.e2e.mjs', 'contacts.e2e.mjs']
      : process.env.PLAYWRIGHT_TEST_MATCH,
  workers: 1,
  // A page compiles its code on first use. On a computer that is busy with other work that takes longer
  // than Playwright's 5 and 30 seconds; a passing check never waits for the limit.
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: 'line',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    browserName: 'chromium',
    launchOptions: process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : undefined,
  },
  webServer: ['ontology-graph.e2e.mjs', 'play-analytics.e2e.mjs', 'login-address.e2e.mjs', 'memo.e2e.mjs', 'tags.e2e.mjs', 'contacts.e2e.mjs', 'site-access.e2e.mjs', 'vault-otp-proposal.e2e.mjs', 'vault-payment.e2e.mjs'].includes(process.env.PLAYWRIGHT_TEST_MATCH || '') ? undefined : {
    command: 'npm run dev -- --host 127.0.0.1 --port 4173',
    cwd: '..',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: false,
  },
});
