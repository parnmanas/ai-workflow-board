// Capture the real viewport first. For a scrolling panel, also capture all rows at the same width.
export async function captureBusiness(page, name) {
  if (!process.env.BUSINESS_SCREENSHOTS) return;
  const viewport = page.viewportSize();
  const file = process.env.BUSINESS_SCREENSHOTS + '/' + viewport.width + '/' + name;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: file + '.png', animations: 'disabled' });
  const overflow = await page.locator('.business-content').evaluate(el => el.scrollHeight - el.clientHeight);
  if (overflow > 1 && !(await page.getByRole('dialog').count())) {
    try {
      await page.setViewportSize({ width: viewport.width, height: viewport.height + overflow + 2 });
      await page.screenshot({ path: file + '-full.png', animations: 'disabled' });
    } finally { await page.setViewportSize(viewport); }
  }
}
