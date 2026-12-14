// Capture the real viewport first. For a scrolling panel, also capture all rows at the same width.
export async function captureBusiness(page, name) {
  if (!process.env.BUSINESS_SCREENSHOTS) return;
  const viewport = page.viewportSize();
  const file = process.env.BUSINESS_SCREENSHOTS + '/' + viewport.width + '/' + name;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: file + '.png', animations: 'disabled' });
  const height = await page.evaluate(() => {
    const dialog = document.querySelector('.business-shell [role="dialog"], .awb-dialog[role="dialog"]');
    const panel = dialog || document.querySelector('.business-marketing-content')
      || document.querySelector('.business-content');
    const regions = dialog ? [dialog, ...dialog.children] : [panel];
    const overflow = Math.max(...regions.map(el => el.scrollHeight - el.clientHeight));
    if (overflow <= 1) return 0;
    return dialog ? Math.ceil((dialog.clientHeight + overflow + 4) / .85) : innerHeight + overflow + 2;
  });
  if (height > viewport.height) {
    try {
      await page.setViewportSize({ width: viewport.width, height });
      await page.screenshot({ path: file + '-full.png', animations: 'disabled' });
    } finally { await page.setViewportSize(viewport); }
  }
}
