/** Waits until something is so. That takes milliseconds, and on a busy computer seconds. */
export async function until(what) {
  for (const end = Date.now() + 20_000; ; await new Promise(resolve => setTimeout(resolve, 5))) {
    const answer = await what();
    if (answer) return answer;
    if (Date.now() > end) throw new Error(`waited in vain: ${what}`);
  }
}
