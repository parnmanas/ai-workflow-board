import { runGithubAction } from './siteAccessGithub';

// One browser-local call per worker. The HTTP response CSP only permits this
// worker to contact api.github.com. Only the selected token crosses this port.
self.onmessage = async ({ data }) => {
  self.onmessage = null;
  if (!Number.isSafeInteger(data?.deadline) || data.deadline > Date.now() + 20_000) {
    self.postMessage({ outcome: 'failed' });
    return;
  }
  try {
    self.postMessage(await runGithubAction(data.target, data.entry, AbortSignal.timeout(15_000), data.deadline));
  } catch {
    self.postMessage({ outcome: 'unknown' });
  }
};
