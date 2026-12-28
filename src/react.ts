import { useEffect, useRef, useSyncExternalStore } from "react";
import { declineAllElicitations, rejectAllPermissions, type AcpClientOptions } from "./client.js";
import type { ContentBlock } from "./protocol.js";
import {
  AcpSessionStore,
  type AcpResumeOptions,
  type AcpSendOptions,
  type AcpSessionSnapshot,
  type AcpSessionStoreOptions,
} from "./session-store.js";

export interface UseAcpSessionOptions extends AcpSessionStoreOptions {
  /** Automatically initialize and open an ACP session on mount (default `false`; connects lazily on first `send()`). */
  autoConnect?: boolean;
  /**
   * Changing this key cleanly disposes the previous session/transport and starts a fresh store. The
   * callbacks (`onPermissionRequest`, `onUpdate`, …) are always those of the last render without it.
   * What a session is made with (`createTransport`, `sessionParams`, `mcpServers`, …) counts from
   * the next connect on; change the key when it has to apply now, e.g. for another API key.
   */
  resetKey?: string | number;
}

export interface UseAcpSessionResult extends AcpSessionSnapshot {
  connect: () => Promise<string>;
  /** Connects and resumes an existing ACP session (`session/resume`), folding replayed updates. */
  resume: (sessionId: string, options?: AcpResumeOptions) => Promise<string>;
  /**
   * See `AcpSessionStore.send()`: pass `{ delivery: "steer" | "queue" }` while streaming. Resolves with
   * `false` when the agent did not take the message, so the UI can keep its text.
   */
  send: (content: string | ContentBlock[], options?: AcpSendOptions) => Promise<boolean>;
  /** Withdraws a pending message by its `pending[].id` (no effect once inserted). */
  withdraw: (pendingId: string) => void;
  /** Closes one of the agent's notices by its `notices[].id`. */
  dismissNotice: (noticeId: string) => void;
  /** Cancels the running turn; pending messages stay and go next. */
  cancel: () => Promise<void>;
  setModel: (modelId: string) => Promise<void>;
  setConfigOption: (configId: string, value: string | boolean) => Promise<void>;
  /** **UNSTABLE**: asks the agent for its quota snapshot again (`quota`). */
  refreshQuota: () => Promise<void>;
  reset: () => void;
  store: AcpSessionStore;
}

/** Store options that lead to those of the last render: the store reads them when it connects. */
function latestOptions(latest: { readonly current: UseAcpSessionOptions }): AcpSessionStoreOptions {
  return {
    createTransport: () => latest.current.createTransport(),
    onUpdate: (update) => latest.current.onUpdate?.(update),
    get sessionParams() {
      return latest.current.sessionParams;
    },
    get clientOptions() {
      const now = () => latest.current.clientOptions;
      const options: AcpClientOptions = {
        ...now(),
        onPermissionRequest: (params, context) => (now()?.onPermissionRequest ?? rejectAllPermissions)(params, context),
      };
      // Only with a handler: it makes the client offer elicitation to the agent.
      if (options.onElicitationRequest)
        options.onElicitationRequest = (params, context) =>
          (now()?.onElicitationRequest ?? declineAllElicitations)(params, context);
      return options;
    },
  };
}

/**
 * React 18/19 hook wrapping `AcpSessionStore` via `useSyncExternalStore`.
 *
 * Works identically with BYOK (`createByokTransport`), local stdio bridges (`createWebSocketTransport`),
 * and remote ACP Streamable HTTP servers (`createHttpSseTransport`).
 */
export function useAcpSession(options: UseAcpSessionOptions): UseAcpSessionResult {
  const latest = useRef(options);
  // The first effect, so the others and events see the options of the render they belong to.
  useEffect(() => {
    latest.current = options;
  });
  const storeRef = useRef<{ key: string | number | undefined; store: AcpSessionStore } | null>(null);
  if (!storeRef.current || storeRef.current.key !== options.resetKey || storeRef.current.store.isDisposed) {
    storeRef.current?.store.dispose();
    latest.current = options; // a child's effect may use the new store before the effect here
    storeRef.current = { key: options.resetKey, store: new AcpSessionStore(latestOptions(latest)) };
  }

  const store = storeRef.current.store;
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  // Dispose on unmount only. The disposal is deferred so React StrictMode's dev-only
  // mount -> unmount -> mount cycle keeps the same store instead of leaving a disposed one.
  const mountedRef = useRef(0);
  useEffect(() => {
    mountedRef.current++;
    return () => {
      mountedRef.current--;
      setTimeout(() => {
        // A mount counter, not a DOM node: read it late on purpose
        // eslint-disable-next-line react-hooks/exhaustive-deps
        if (mountedRef.current === 0 || storeRef.current?.store !== store) store.dispose();
      }, 0);
    };
  }, [store]);

  useEffect(() => {
    if (options.autoConnect) {
      void store.connect().catch(() => {
        // Error state is captured on snapshot.error
      });
    }
  }, [store, options.autoConnect]);

  return {
    ...snapshot,
    connect: () => store.connect(),
    resume: (sessionId, resumeOptions) => store.resume(sessionId, resumeOptions),
    send: (content, sendOptions) => store.send(content, sendOptions),
    withdraw: (pendingId) => store.withdraw(pendingId),
    dismissNotice: (noticeId) => store.dismissNotice(noticeId),
    cancel: () => store.cancel(),
    setModel: (modelId) => store.setModel(modelId),
    setConfigOption: (configId, value) => store.setConfigOption(configId, value),
    refreshQuota: () => store.refreshQuota(),
    reset: () => store.reset(),
    store,
  };
}
