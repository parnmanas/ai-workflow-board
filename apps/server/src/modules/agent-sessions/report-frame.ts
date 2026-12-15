// AWB itself disallows inline scripts. This public document has a separate
// policy and contains no private data. Only the parent can supply the report,
// once. The second sandbox keeps the report away from the receiver and makes
// frame-src 'none' apply even to navigation of the report's own frame.
export const reportFrameHeaders = {
  'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; font-src data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'self'",
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
  'Cache-Control': 'no-store',
};

export const reportFrame = String.raw`<!doctype html><meta charset="utf-8">
<style>html,body,iframe{display:block;margin:0;border:0;width:100%;height:100%}</style>
<body><script>
addEventListener('message', function receive({source, origin, data}) {
  if (parent === window || source !== parent || origin !== new URL(location.href).origin ||
      data?.type !== 'awb-report' || typeof data.html !== 'string') return;
  removeEventListener('message', receive);
  const base = data.base;
  if (base && (typeof base !== 'string' || !/^https?:\/\/[^\s"'<>;]+\/report-media\/[a-f0-9]{48}\/assets\/$/.test(base)
      || new URL(base).origin !== origin)) return;
  // Apply the view restriction in the trusted wrapper before creating the
  // srcdoc. It is inherited and cannot be removed by rewriting the report DOM.
  const policy = document.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  const media = base ? 'data: ' + base : 'data:';
  policy.content = 'img-src ' + media + '; media-src ' + media + '; base-uri ' + (base || "'none'");
  document.head.append(policy);
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  frame.title = data.title;
  frame.srcdoc = data.html;
  document.body.append(frame);
});
</script>`;
