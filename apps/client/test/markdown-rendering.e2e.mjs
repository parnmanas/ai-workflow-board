import { test, expect } from '@playwright/test';

test('a Codex comparison shows the JPG inline and opens the linked original PNG', async ({ page }) => {
  await page.goto('/test/fixtures/markdown-rendering.html?surface=session');
  await page.waitForFunction(() => typeof window.renderTranscript === 'function');
  const bytes = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    const sample = (mime, width) => {
      canvas.width = width;
      canvas.height = 24;
      canvas.getContext('2d').fillRect(0, 0, width, 24);
      return canvas.toDataURL(mime).split(',')[1];
    };
    return { jpg: sample('image/jpeg', 64), png: sample('image/png', 256) };
  });
  const folder = 'F:/repo/Saved/Screenshots';
  const preview = folder + '/river-comparison.jpg';
  const full = folder + '/river-comparison.png';
  const fixed = folder + '/fixed-river-valley.png';
  const lowSun = folder + '/low-sun-comparison.png';
  const reads = [];
  await page.route('**/agent-sessions/hosts/test-host/codex/sessions/test-session/local-image?*', async route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    reads.push(path);
    if (path === full && reads.filter(p => p === full).length === 1) {
      return route.fulfill({ status: 404, json: { message: 'Original unavailable on host' } });
    }
    const jpg = path === preview;
    await route.fulfill({ contentType: jpg ? 'image/jpeg' : 'image/png', body: Buffer.from(jpg ? bytes.jpg : bytes.png, 'base64') });
  });
  await page.evaluate(text => window.renderTranscript(text), [
    `[![같은 강가에서 비교한 원본 나무, 수정 전 임포스터, 수정 후 임포스터](${preview})](${full})`,
    `평균 밝기는 **78.3**입니다. [수정 후 전체 화면](${fixed}) · [역광 비교](${lowSun})`,
  ].join('\n\n'));
  const images = page.locator('figure[data-block="markdown-image"] img');
  await expect(images).toHaveCount(3);
  await expect(images.first()).toHaveJSProperty('naturalWidth', 64);
  await expect(images.nth(1)).toHaveJSProperty('naturalWidth', 256);
  await expect(images.nth(2)).toHaveJSProperty('naturalWidth', 256);
  expect([...reads].sort()).toEqual([preview, fixed, lowSun].sort());
  await images.first().click();
  const gallery = page.getByRole('dialog');
  await expect(gallery).toContainText('Original unavailable on host');
  await expect(gallery.locator('a[download]')).toHaveCount(0);
  await gallery.getByTestId('media-lightbox-broken').getByRole('button').click();
  await expect(gallery.locator('img')).toHaveJSProperty('naturalWidth', 256);
  await expect(gallery.locator('a[download]')).toHaveAttribute('download', 'river-comparison.png');
  await page.keyboard.press('Escape');
  await images.nth(2).click();
  await expect(gallery.locator('a[download]')).toHaveAttribute('download', 'low-sun-comparison.png');
  expect(reads.filter(path => path === full)).toHaveLength(2);
});

test('prev and next walk a session\'s pictures in the order they stand, whatever order they load in', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, baseURL: test.info().project.use.baseURL });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/test/fixtures/markdown-rendering.html?surface=session');
  await page.waitForFunction(() => typeof window.renderTranscript === 'function');
  // Six pictures that differ in width. The first ones answer last, and long texts keep the later ones away from the screen.
  const widths = [40, 60, 80, 100, 120, 140];
  const bytes = await page.evaluate(list => list.map((width) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = 30;
    canvas.getContext('2d').fillRect(0, 0, width, 30);
    return canvas.toDataURL('image/png').split(',')[1];
  }), widths);
  const reads = [];
  await page.route('**/agent-sessions/hosts/test-host/codex/sessions/test-session/local-image?*', async route => {
    const at = Number(/shot-(\d)/.exec(new URL(route.request().url()).searchParams.get('path'))[1]);
    reads.push(at);
    await new Promise(resolve => setTimeout(resolve, (5 - at) * 120));
    await route.fulfill({ contentType: 'image/png', body: Buffer.from(bytes[at], 'base64') });
  });
  const filler = Array.from({ length: 60 }, (_, i) => `Line ${i} of a long answer.`).join('\n\n');
  await page.evaluate(text => window.renderTranscript(text), widths
    .map((_, i) => `![shot ${i}](F:/repo/shots/shot-${i}.png)${i % 2 ? `\n\n${filler}` : ''}`).join('\n\n'));
  const pictures = page.locator('[data-session-media]');
  await expect(pictures).toHaveCount(6);
  await expect(pictures.nth(1).locator('img')).toHaveJSProperty('naturalWidth', widths[1]);
  expect(reads).not.toContain(5);

  await pictures.nth(1).locator('img').tap();
  const viewer = page.getByTestId('media-lightbox');
  const shows = async (at) => {
    await expect(viewer.getByTestId('media-lightbox-counter')).toHaveText(`${at + 1} / 6`);
    await expect(viewer.locator('img')).toHaveJSProperty('naturalWidth', widths[at]);
  };
  await shows(1);
  const client = await context.newCDPSession(page);
  const swipe = async (dx) => {
    const box = await viewer.getByTestId('zoom-stage').boundingBox();
    const y = box.y + box.height / 2;
    const x = box.x + box.width / 2 - dx / 2;
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (const part of [0.25, 0.5, 0.75, 1]) await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * part, y }] });
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  for (const at of [2, 3]) { await viewer.getByTestId('media-lightbox-next').tap(); await shows(at); }
  for (const at of [4, 5]) { await swipe(-220); await shows(at); }
  // The last one is the end: no way round to the first, by button, swipe or key — and the viewer stays open.
  await expect(viewer.getByTestId('media-lightbox-next')).toHaveAttribute('aria-disabled', 'true');
  await viewer.getByTestId('media-lightbox-next').tap({ force: true });
  await swipe(-220);
  await page.keyboard.press('ArrowRight');
  await shows(5);
  for (const at of [4, 3, 2, 1, 0]) { await page.keyboard.press('ArrowLeft'); await shows(at); }
  await swipe(220);
  await shows(0);
  expect(errors).toEqual([]);
  await context.close();
});

const formula = String.raw`\[
\text{아래로 당기는 힘}
=\sum_{\text{모든 원자}}
\frac{G\times\text{내 질량}\times\text{원자 질량}}
{(\text{나와 그 원자의 거리})^2}
\times\text{아래 방향 성분의 비율}
\]`;

for (const surface of ['session', 'chat', 'ticket', 'artifact']) {
for (const width of [360, 768, 1280]) {
  test(`${surface} formulas and tables render and scroll within the answer at ${width}px`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/test/fixtures/markdown-rendering.html?surface=${surface}`);
    await page.waitForFunction(() => typeof window.renderTranscript === 'function');
    const source = '# 중력 계산\n\n' + formula + '\n\n문장 안의 \\(r^2\\) 수식.\n\n| 항목 | 설명 |\n| --- | --- |\n| 질량 | ' + '긴표내용'.repeat(50) + ' |\n\n```sh\necho gravity\n```';
    await page.evaluate(text => window.renderTranscript(text), source);
    await expect(page.locator('.katex')).toHaveCount(2);
    await expect(page.locator('h1')).toHaveText('중력 계산');
    await page.evaluate(() => document.fonts.ready);
    expect(await page.locator('.katex').first().evaluate(el => getComputedStyle(el).fontFamily)).toContain('KaTeX');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    const math = page.locator('.katex-display');
    expect(await math.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
    if (width === 360) {
      expect(await math.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
      await math.evaluate(el => { el.scrollLeft = el.scrollWidth; });
      expect(await math.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    }
    await expect(page.getByRole('button', { name: 'Copy code' })).toBeVisible();
    await page.evaluate(() => window.renderTranscript('\\[\\frac{1}{'));
    await expect(page.locator('.math-pending')).toHaveText('\\[\\frac{1}{');
    await page.evaluate(() => window.renderTranscript('\\[\\frac{1}{2}\\]'));
    await expect(page.locator('.katex-display')).toHaveCount(1);
    await expect(page.locator('.math-pending')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

}

for (const width of [360, 768, 1280]) {
  test(`streamed responses stay attached across a user prompt at ${width}px`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/test/fixtures/markdown-rendering.html?surface=session');
    await page.waitForFunction(() => typeof window.renderSessionEvents === 'function');
    for (const [kind, head, tail] of [
      ['table', '| 방식 | 영향 |\n| --- | --- |\n| ACM | 인증서 관리 |\n| Cloudflare | 요청 연결 |\n| Workers | 단순 전달이면 부담이 ', '작을 수 있습니다. |\n\n뒤 문장도 유지합니다.'],
      ['plain', '단순 전달이면 부담이 ', '작을 수 있습니다.'],
      ['code', '```js\nconst value = ', '42;\n```'],
      ['math', '\\[\\frac{1}{', '2}\\]'],
    ]) {
      const first = { id: `${kind}:1`, seq: 1, turn_id: 'running', type: 'text', payload: { text: head }, created_at: '2026-10-26T12:53:00Z' };
      const prompt = { id: 'local:steering', seq: 2, turn_id: 'steering', type: 'user_prompt', payload: { text: '도메인 처리만 workers 로 만들 수도 있어?' }, created_at: '2026-10-26T12:53:01Z' };
      const last = { id: `${kind}:3`, seq: 3, turn_id: 'running', type: 'text', payload: { text: tail }, created_at: '2026-10-26T12:53:02Z' };
      await page.evaluate(events => window.renderSessionEvents(events), [first]);
      const assistant = page.locator('[data-block="assistant"]');
      await expect(assistant).toHaveCount(1);
      const original = await assistant.elementHandle();
      await page.evaluate(events => window.renderSessionEvents(events), [first, prompt]);
      await expect(page.locator('[data-block="prompt"]')).toHaveText(prompt.payload.text);
      await page.evaluate(events => window.renderSessionEvents(events), [first, prompt, last]);
      await expect(assistant).toHaveCount(1);
      expect(await original.evaluate(el => el.isConnected)).toBe(true);
      await original.dispose();
      if (kind === 'table') {
        await expect(assistant.locator('tbody tr')).toHaveCount(3);
        await expect(assistant.locator('tbody tr').last().locator('td').last()).toHaveText('단순 전달이면 부담이 작을 수 있습니다.');
        await expect(assistant.locator('p').last()).toHaveText('뒤 문장도 유지합니다.');
      } else if (kind === 'plain') {
        await expect(assistant).toHaveText(head + tail);
      } else if (kind === 'code') {
        await expect(assistant.locator('pre code')).toHaveText('const value = 42;\n');
      } else {
        await expect(assistant.locator('.katex-display')).toHaveCount(1);
        await expect(assistant.locator('.math-pending')).toHaveCount(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    }
    expect(errors).toEqual([]);
  });
}
