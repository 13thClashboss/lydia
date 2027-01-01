/**
 * Coalesce many rapid updates (streamed model tokens) into at most one
 * callback per animation frame, so React does not re-render the chat for
 * every token. Falls back to setTimeout where requestAnimationFrame is
 * missing (tests, background webviews).
 */
export function createFrameCoalescer(apply: () => void) {
  let handle = 0;
  const run = () => {
    handle = 0;
    apply();
  };
  return {
    schedule() {
      if (handle) return;
      if (typeof requestAnimationFrame === 'function') {
        handle = requestAnimationFrame(run);
      } else {
        handle = setTimeout(run, 16) as unknown as number;
      }
    },
    cancel() {
      if (!handle) return;
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle);
      else clearTimeout(handle);
      handle = 0;
    },
  };
}
