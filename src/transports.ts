import type { AcpTransport, FetchLike, JsonRpcMessage } from "./protocol.js";

/**
 * Creates a linked in-memory pair of ACP transports `[clientTransport, agentTransport]`.
 *
 * Messages are delivered asynchronously via microtasks to preserve JSON-RPC ordering
 * and avoid re-entrant stack issues.
 */
export function createMemoryTransportPair(): [AcpTransport, AcpTransport] {
  const clientListeners = new Set<(msg: JsonRpcMessage) => void>();
  const agentListeners = new Set<(msg: JsonRpcMessage) => void>();
  const clientCloseListeners = new Set<(reason?: unknown) => void>();
  const agentCloseListeners = new Set<(reason?: unknown) => void>();
  let closed = false;

  function closeBoth(reason?: unknown): void {
    if (closed) return;
    closed = true;
    for (const cb of clientCloseListeners) cb(reason);
    for (const cb of agentCloseListeners) cb(reason);
    clientListeners.clear();
    agentListeners.clear();
    clientCloseListeners.clear();
    agentCloseListeners.clear();
  }

  function deliver(listeners: Set<(msg: JsonRpcMessage) => void>, msg: JsonRpcMessage): void {
    if (closed) return;
    // Clone via JSON round-trip so neither side accidentally mutates the other's objects.
    const snapshot = JSON.parse(JSON.stringify(msg)) as JsonRpcMessage;
    queueMicrotask(() => {
      if (closed) return;
      for (const cb of listeners) cb(snapshot);
    });
  }

  const clientTransport: AcpTransport = {
    send(msg) {
      if (closed) throw new Error("ACP memory transport is closed");
      deliver(agentListeners, msg);
    },
    onMessage(handler) {
      clientListeners.add(handler);
      return () => {
        clientListeners.delete(handler);
      };
    },
    onClose(handler) {
      clientCloseListeners.add(handler);
      return () => {
        clientCloseListeners.delete(handler);
      };
    },
    close() {
      closeBoth("closed");
    },
  };

  const agentTransport: AcpTransport = {
    send(msg) {
      if (closed) throw new Error("ACP memory transport is closed");
      deliver(clientListeners, msg);
    },
    onMessage(handler) {
      agentListeners.add(handler);
      return () => {
        agentListeners.delete(handler);
      };
    },
    onClose(handler) {
      agentCloseListeners.add(handler);
      return () => {
        agentCloseListeners.delete(handler);
      };
    },
    close() {
      closeBoth("closed");
    },
  };

  return [clientTransport, agentTransport];
}

// -----------------------------------------------------------------------------
// WebSocket Transport (browsers, Web Workers, Bun, Node 22+)
// -----------------------------------------------------------------------------

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: (ev: unknown) => void): void;
  addEventListener(type: "close", listener: (ev: { code?: number; reason?: string }) => void): void;
}

export interface WebSocketTransportOptions {
  protocols?: string | string[];
  /** Custom WebSocket constructor (defaults to `globalThis.WebSocket`). */
  WebSocket?: new (url: string, protocols?: string | string[]) => WebSocketLike;
}

/**
 * Connects to an ACP WebSocket endpoint (such as `acp-web bridge` at `ws://127.0.0.1:4174`).
 */
export function createWebSocketTransport(
  url: string,
  options: WebSocketTransportOptions = {},
): AcpTransport {
  const WS =
    options.WebSocket ??
    (globalThis.WebSocket as unknown as
      | (new (url: string, protocols?: string | string[]) => WebSocketLike)
      | undefined);
  if (!WS) {
    throw new Error(
      "No WebSocket implementation found on globalThis. Pass options.WebSocket or use a browser / Node 22+ / Bun.",
    );
  }

  const socket = options.protocols ? new WS(url, options.protocols) : new WS(url);
  const messageListeners = new Set<(msg: JsonRpcMessage) => void>();
  const closeListeners = new Set<(reason?: unknown) => void>();
  const decoder = new TextDecoder();
  let closed = false;

  const ready = new Promise<void>((resolve, reject) => {
    if (socket.readyState === 1) {
      resolve();
      return;
    }
    let settled = false;
    socket.addEventListener("open", () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });
    socket.addEventListener("error", (ev) => {
      if (!settled) {
        settled = true;
        reject(
          ev instanceof Error ? ev : new Error(`Failed to open ACP WebSocket connection to ${url}`),
        );
      }
    });
    socket.addEventListener("close", (ev) => {
      if (!settled) {
        settled = true;
        reject(new Error(`ACP WebSocket closed before open (code ${ev.code ?? 1006})`));
      }
    });
  });

  function dispatchText(raw: string): void {
    const trimmed = raw.trim();
    if (!trimmed) return;
    // Support either a single JSON-RPC object per frame or newline-delimited frames.
    const lines = trimmed.includes("\n") ? trimmed.split("\n") : [trimmed];
    for (const line of lines) {
      const s = line.trim();
      if (!s) continue;
      try {
        const parsed = JSON.parse(s) as JsonRpcMessage | JsonRpcMessage[];
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const msg of items) {
          for (const cb of messageListeners) cb(msg);
        }
      } catch {
        // Ignore malformed frames rather than crashing the connection.
      }
    }
  }

  socket.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") {
      dispatchText(ev.data);
    } else if (ev.data instanceof ArrayBuffer) {
      dispatchText(decoder.decode(new Uint8Array(ev.data)));
    } else if (ArrayBuffer.isView(ev.data)) {
      dispatchText(decoder.decode(new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)));
    }
  });

  socket.addEventListener("close", (ev) => {
    if (closed) return;
    closed = true;
    const reason = ev.reason || `WebSocket closed (code ${ev.code ?? 1000})`;
    for (const cb of closeListeners) cb(reason);
  });

  return {
    ready,
    async send(message) {
      await ready;
      if (closed) throw new Error("ACP WebSocket transport is closed");
      socket.send(JSON.stringify(message));
    },
    onMessage(handler) {
      messageListeners.add(handler);
      return () => {
        messageListeners.delete(handler);
      };
    },
    onClose(handler) {
      closeListeners.add(handler);
      return () => {
        closeListeners.delete(handler);
      };
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        socket.close(1000, "client closed");
      } catch {
        // ignore
      }
      for (const cb of closeListeners) cb("closed");
    },
  };
}

// -----------------------------------------------------------------------------
// Streamable HTTP / SSE Transport (remote ACP servers like Contexter `/api/acp`)
// -----------------------------------------------------------------------------

export interface HttpSseTransportOptions {
  /** Static HTTP headers (e.g. `{ "X-API-Key": "..." }` or `{ Authorization: "Bearer ..." }`). */
  headers?: Record<string, string>;
  /** Dynamic header resolver invoked before each request. */
  getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Fetch credentials mode (`"include"` for cookie-authenticated endpoints). */
  credentials?: RequestCredentials;
  /** Custom fetch implementation (defaults to `globalThis.fetch`). */
  fetch?: FetchLike;
}

/**
 * Connects to a remote ACP-over-HTTP / Streamable HTTP endpoint (such as Contexter's `/api/acp`).
 *
 * Each JSON-RPC request is `POST`ed with `Accept: text/event-stream, application/json`.
 * Streamed SSE events (`data: {...}`) are dispatched incrementally as `JsonRpcMessage`s
 * (so `session/update` notifications arrive live before the final JSON-RPC response).
 */
export function createHttpSseTransport(
  url: string,
  options: HttpSseTransportOptions = {},
): AcpTransport {
  const fetchFn: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const messageListeners = new Set<(msg: JsonRpcMessage) => void>();
  const closeListeners = new Set<(reason?: unknown) => void>();
  const activeControllers = new Set<AbortController>();
  let closed = false;
  let sessionHeaderId: string | undefined;

  function emit(msg: JsonRpcMessage): void {
    if (closed) return;
    for (const cb of messageListeners) cb(msg);
  }

  async function consumeSseStream(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];

    const flushEvent = () => {
      if (dataLines.length === 0) return;
      const payload = dataLines.join("\n").trim();
      dataLines = [];
      if (!payload || payload === "[DONE]") return;
      try {
        const parsed = JSON.parse(payload) as JsonRpcMessage | JsonRpcMessage[];
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) emit(item);
      } catch {
        // Ignore non-JSON SSE keepalives/comments
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx: number;
        while ((nlIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
          buffer = buffer.slice(nlIdx + 1);
          if (line === "") {
            flushEvent();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
      }
      if (buffer.trim().startsWith("data:")) {
        dataLines.push(buffer.trim().slice(5).trimStart());
      }
      flushEvent();
    } finally {
      reader.releaseLock();
    }
  }

  return {
    async send(message) {
      if (closed) throw new Error("ACP HTTP transport is closed");
      const dynamicHeaders = options.getHeaders ? await options.getHeaders() : {};
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
        ...options.headers,
        ...dynamicHeaders,
        ...(sessionHeaderId ? { "acp-session-id": sessionHeaderId } : {}),
      };

      const controller = new AbortController();
      activeControllers.add(controller);
      // An open SSE stream keeps its controller registered until it ends, so close() can abort it.
      let streaming = false;

      try {
        const response = await fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify(message),
          credentials: options.credentials,
          signal: controller.signal,
        });

        const returnedSessionId =
          response.headers.get("acp-session-id") ?? response.headers.get("mcp-session-id");
        if (returnedSessionId) sessionHeaderId = returnedSessionId;

        if (!response.ok) {
          const errText = await response.text().catch(() => response.statusText);
          if ("id" in message && message.id !== undefined) {
            emit({
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: -32000 - response.status,
                message: `HTTP ${response.status}: ${errText.slice(0, 500)}`,
              },
            });
            return;
          }
          throw new Error(`HTTP ${response.status}: ${errText.slice(0, 500)}`);
        }

        if (response.status === 202 || response.status === 204) {
          return;
        }

        const contentType = response.headers.get("content-type") ?? "";
        if (contentType.includes("text/event-stream") && response.body) {
          // Consume stream without blocking `send()` so notifications like `session/cancel`
          // can be sent concurrently while a `session/prompt` SSE stream is open.
          streaming = true;
          void consumeSseStream(response.body)
            .catch((err) => {
              if (!closed && "id" in message && message.id !== undefined) {
                emit({
                  jsonrpc: "2.0",
                  id: message.id,
                  error: {
                    code: -32000,
                    message: err instanceof Error ? err.message : String(err),
                  },
                });
              }
            })
            .finally(() => activeControllers.delete(controller));
          return;
        }

        const text = await response.text();
        if (!text.trim()) return;
        const parsed = JSON.parse(text) as JsonRpcMessage | JsonRpcMessage[];
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) emit(item);
      } finally {
        if (!streaming) activeControllers.delete(controller);
      }
    },
    onMessage(handler) {
      messageListeners.add(handler);
      return () => {
        messageListeners.delete(handler);
      };
    },
    onClose(handler) {
      closeListeners.add(handler);
      return () => {
        closeListeners.delete(handler);
      };
    },
    close() {
      if (closed) return;
      closed = true;
      for (const c of activeControllers) c.abort();
      activeControllers.clear();
      for (const cb of closeListeners) cb("closed");
    },
  };
}
