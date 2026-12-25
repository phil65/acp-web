const started = new WeakSet<object>();

/**
 * Notes that `update` was a `tool_call` in ACP v1, which starts a call, and returns it. v2's
 * `tool_call_update` cannot say that, and a v1 agent may use the id of a call of an earlier turn again.
 */
export function startsToolCall<T extends object>(update: T): T {
  started.add(update);
  return update;
}

/** Whether a v1 agent started a new call with `update`. */
export const isToolCallStart = (update: object): boolean => started.has(update);
