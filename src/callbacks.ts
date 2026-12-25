/**
 * Calls a listener or callback of the app. Its error is reported and goes no further: it must not
 * stop the caller, which still has the message to handle.
 */
export function callSafely<A extends unknown[]>(callback: ((...args: A) => void) | undefined, ...args: A): void {
  try {
    callback?.(...args);
  } catch (err) {
    console.error("acp-web: a listener threw", err);
  }
}
