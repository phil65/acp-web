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
// Streamable HTTP Transport (remote ACP servers like Contexter `/api/acp`)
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

/** The transport `createHttpSseTransport` returns. */
export interface HttpSseTransport extends AcpTransport {
  /** The server's `Acp-Connection-Id`, once `initialize` was answered with one. */
  readonly connectionId: string | undefined;
  /**
   * Settles once the transport has closed and the server has answered its `DELETE` (or that
   * failed, or took over 10 s). Never rejects. Await it before a process exits, so the server
   * ends the connection and any turn still running in it.
   */
  readonly closed: Promise<void>;
}

const HEADER_CONNECTION_ID = "acp-connection-id";
const HEADER_SESSION_ID = "acp-session-id";
/** Statuses meaning the server rejected the credentials or no longer knows the connection. */
const CONNECTION_GONE = new Set([401, 403, 404, 410]);
const DELETE_TIMEOUT_MS = 10_000;

type Json = Record<string, unknown>;

const isJsonObject = (value: unknown): value is Json =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const sessionIdIn = (value: unknown): string | undefined =>
  isJsonObject(value) && typeof value.sessionId === "string" ? value.sessionId : undefined;

/** A JSON-RPC id as a map key (`1` and `"1"` are different ids). */
const idKey = (id: unknown): string | undefined =>
  typeof id === "number" ? `n:${id}` : typeof id === "string" ? `s:${id}` : undefined;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Hands each `data:` event of an SSE body to `onMessage` as it arrives; ends with the body. */
async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onMessage: (message: JsonRpcMessage) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];

  const dispatch = () => {
    if (data.length === 0) return;
    const payload = data.join("\n").trim();
    data = [];
    if (!payload || payload === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return; // not a message
    }
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      if (isJsonObject(item)) onMessage(item as unknown as JsonRpcMessage);
    }
  };
  const line = (text: string) => {
    if (text === "") dispatch();
    else if (text.startsWith("data:")) data.push(text.slice(text.startsWith("data: ") ? 6 : 5));
    // `event:`, `id:`, `retry:` and `:` comments (keep-alives) carry nothing for ACP
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // Lines end in CRLF, LF or CR; a CR at the end may be the first half of a CRLF.
      const cut = buffer.endsWith("\r") ? buffer.length - 1 : buffer.length;
      const lines = buffer.slice(0, cut).split(/\r\n|\n|\r/);
      buffer = lines.pop()! + buffer.slice(cut);
      for (const text of lines) line(text);
    }
    buffer += decoder.decode();
    for (const text of buffer.split(/\r\n|\n|\r/)) line(text);
    dispatch();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Connects to a remote ACP server over HTTP (such as Contexter's `/api/acp`), in one of two
 * ways, chosen by how the server answers the first POST (`initialize`):
 *
 * - **Streamable HTTP** (ACP's transport RFD, as the official SDK's `AcpServer` speaks it): the
 *   answer carries an `Acp-Connection-Id` header, which every later request sends. Replies and
 *   notifications come on long-lived `GET` streams (`Accept: text/event-stream`): one for the
 *   connection (answers to `session/new`, `session/list`, `session/load`, ...) and one per
 *   session (`Acp-Session-Id`), opened when a result names a new session or before the first
 *   message for one (`session/resume`, `session/load`); any number of sessions share the
 *   connection. POSTs are sent one at a time, in order, and answered with an empty 202. A
 *   stream that ends while the transport is open closes it with the reason: ACP cannot resume
 *   a stream yet (no event ids), so a lost message could leave a turn waiting forever.
 *   Reconnect with a new transport and `session/resume`. `close()` ends the streams and sends
 *   `DELETE`, which ends the connection and any turn running in it (see `closed`). In a
 *   browser on another origin the server has to expose the header
 *   (`Access-Control-Expose-Headers: Acp-Connection-Id`).
 * - **Replies in the POST's response** (earlier drafts; servers that answer this way): each
 *   message is POSTed with `Accept: text/event-stream, application/json` and its replies come
 *   in that response, as JSON or as SSE events dispatched as they arrive (so `session/update`
 *   notifications stream in before the final response). An `Acp-Session-Id` /
 *   `Mcp-Session-Id` header from the server is sent back on later requests.
 */
export function createHttpSseTransport(
  url: string,
  options: HttpSseTransportOptions = {},
): HttpSseTransport {
  const fetchFn: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const messageListeners = new Set<(msg: JsonRpcMessage) => void>();
  const closeListeners = new Set<(reason?: unknown) => void>();
  /** Requests and streams in flight, aborted on close. */
  const controllers = new Set<AbortController>();
  let closed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  /** Decided by the first successful answer. */
  let mode: "unknown" | "streams" | "replies" = "unknown";
  let firstPost: Promise<void> | undefined;

  // Replies in the POST's response
  let replySessionId: string | undefined;

  // Streamable HTTP
  let connectionId: string | undefined;
  let postQueue: Promise<void> = Promise.resolve();
  /** Each session's stream, settled once the server has accepted it. */
  const sessionStreams = new Map<string, Promise<void>>();
  /** The session of each agent request still to answer: its answer carries the session header. */
  const agentRequestSessions = new Map<string, string>();

  function dispatch(msg: JsonRpcMessage): void {
    if (closed) return;
    for (const cb of messageListeners) cb(msg);
  }

  /** Answers a request that could not be delivered with a JSON-RPC error; false for others. */
  function failRequest(message: JsonRpcMessage, text: string, status?: number): boolean {
    if (!("method" in message) || !("id" in message) || message.id === undefined) return false;
    dispatch({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: status ? -32000 - status : -32000, message: text },
    });
    return true;
  }

  function shutDown(reason: string): void {
    if (closed) return;
    closed = true;
    for (const c of controllers) c.abort();
    controllers.clear();
    sessionStreams.clear();
    void deleteConnection().finally(resolveClosed);
    for (const cb of closeListeners) cb(reason);
  }

  async function headers(extra: Record<string, string>): Promise<Record<string, string>> {
    const dynamicHeaders = options.getHeaders ? await options.getHeaders() : {};
    return { ...options.headers, ...dynamicHeaders, ...extra };
  }

  function track(): AbortController {
    const controller = new AbortController();
    controllers.add(controller);
    return controller;
  }

  async function post(
    message: JsonRpcMessage,
    extra: Record<string, string>,
    signal: AbortSignal,
  ): Promise<Response> {
    return fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
        ...(await headers(extra)),
      },
      body: JSON.stringify(message),
      credentials: options.credentials,
      signal,
    });
  }

  async function httpFailure(response: Response): Promise<string> {
    const text = await response.text().catch(() => "");
    return `HTTP ${response.status}${text ? `: ${text.slice(0, 500)}` : ""}`;
  }

  // --- Replies in the POST's response --------------------------------------------------------

  async function handleReply(
    message: JsonRpcMessage,
    response: Response,
    controller: AbortController,
  ): Promise<void> {
    // An open SSE body keeps its controller registered until it ends, so close() can abort it.
    let streaming = false;
    try {
      const returnedSessionId =
        response.headers.get(HEADER_SESSION_ID) ?? response.headers.get("mcp-session-id");
      if (returnedSessionId) replySessionId = returnedSessionId;

      if (!response.ok) {
        const failure = await httpFailure(response);
        if (failRequest(message, failure, response.status)) return;
        throw new Error(failure);
      }
      if (response.status === 202 || response.status === 204) return;

      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/event-stream") && response.body) {
        // Read without blocking `send()`, so `session/cancel` can go out while a prompt's
        // stream is open.
        streaming = true;
        void readSseStream(response.body, dispatch)
          .catch((err) => {
            if (!closed) failRequest(message, errorText(err));
          })
          .finally(() => controllers.delete(controller));
        return;
      }

      const text = await response.text();
      if (!text.trim()) return;
      const parsed = JSON.parse(text) as JsonRpcMessage | JsonRpcMessage[];
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) dispatch(item);
    } finally {
      if (!streaming) controllers.delete(controller);
    }
  }

  async function sendWithReply(message: JsonRpcMessage): Promise<void> {
    const controller = track();
    let response: Response;
    try {
      response = await post(
        message,
        replySessionId ? { [HEADER_SESSION_ID]: replySessionId } : {},
        controller.signal,
      );
    } catch (err) {
      controllers.delete(controller);
      throw err;
    }
    await handleReply(message, response, controller);
  }

  // --- Streamable HTTP -----------------------------------------------------------------------

  /** A message from one of the connection's streams. */
  function receive(msg: JsonRpcMessage): void {
    if (closed) return;
    const m = msg as unknown as Json;
    if (typeof m.method === "string") {
      const key = idKey(m.id);
      const sessionId = sessionIdIn(m.params);
      if (key && sessionId) agentRequestSessions.set(key, sessionId);
    } else {
      // `session/new` or `session/fork` answered: listen before the client asks anything.
      const sessionId = sessionIdIn(m.result);
      // A failure is retried by the session's next message.
      if (sessionId) openSessionStream(sessionId).catch(() => {});
    }
    dispatch(msg);
  }

  /** Opens the connection's stream or a session's; settles once the server accepted it. */
  async function openStream(sessionId?: string): Promise<void> {
    const scope = sessionId ? `session stream (${sessionId})` : "connection stream";
    const controller = track();
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: "GET",
        headers: await headers({
          accept: "text/event-stream",
          [HEADER_CONNECTION_ID]: connectionId!,
          ...(sessionId ? { [HEADER_SESSION_ID]: sessionId } : {}),
        }),
        credentials: options.credentials,
        signal: controller.signal,
      });
    } catch (err) {
      controllers.delete(controller);
      throw err;
    }
    if (!response.ok || !response.body) {
      controllers.delete(controller);
      const reason = `ACP ${scope} refused: ${await httpFailure(response)}`;
      if (CONNECTION_GONE.has(response.status)) shutDown(reason);
      throw new Error(reason);
    }
    void readSseStream(response.body, receive)
      // A stream ends with its connection; anything else may have lost a message.
      .then(
        () => shutDown(`ACP ${scope} ended`),
        (err) => shutDown(`ACP ${scope} failed: ${errorText(err)}`),
      )
      .finally(() => controllers.delete(controller));
  }

  function openSessionStream(sessionId: string): Promise<void> {
    let open = sessionStreams.get(sessionId);
    if (!open) {
      const opening = openStream(sessionId);
      sessionStreams.set(sessionId, opening);
      opening.catch(() => {
        if (sessionStreams.get(sessionId) === opening) sessionStreams.delete(sessionId);
      });
      open = opening;
    }
    return open;
  }

  /** `initialize` answered with a connection id: listen on the connection, then answer. */
  async function connect(message: JsonRpcMessage, response: Response): Promise<void> {
    let result: unknown;
    try {
      result = JSON.parse(await response.text());
    } catch {
      result = undefined;
    }
    if (!isJsonObject(result)) {
      failRequest(message, "ACP initialize response was not a JSON-RPC message");
      shutDown("ACP initialize response was not a JSON-RPC message");
      return;
    }
    try {
      await openStream();
    } catch (err) {
      failRequest(message, errorText(err));
      shutDown(errorText(err));
      return;
    }
    receive(result as unknown as JsonRpcMessage);
  }

  function sendConnected(message: JsonRpcMessage): Promise<void> {
    // One at a time: the server sees messages in the order the client wrote them (a
    // `session/cancel` after its prompt, a permission answer before the next request).
    const next = postQueue.then(() => postConnected(message));
    postQueue = next.catch(() => {});
    return next;
  }

  async function postConnected(message: JsonRpcMessage): Promise<void> {
    if (closed) throw new Error("ACP HTTP transport is closed");
    const m = message as unknown as Json;
    let sessionId: string | undefined;
    if (typeof m.method === "string") {
      sessionId = sessionIdIn(m.params);
    } else {
      const key = idKey(m.id);
      if (key) {
        sessionId = agentRequestSessions.get(key);
        agentRequestSessions.delete(key);
      }
    }
    if (sessionId) {
      try {
        await openSessionStream(sessionId);
      } catch (err) {
        if (failRequest(message, errorText(err))) return;
        throw err;
      }
    }
    const controller = track();
    try {
      const response = await post(
        message,
        {
          [HEADER_CONNECTION_ID]: connectionId!,
          ...(sessionId ? { [HEADER_SESSION_ID]: sessionId } : {}),
        },
        controller.signal,
      );
      if (response.ok) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      const failure = await httpFailure(response);
      const answered = failRequest(message, failure, response.status);
      if (CONNECTION_GONE.has(response.status)) {
        shutDown(`ACP connection refused by the server: ${failure}`);
      }
      if (!answered) throw new Error(failure);
    } finally {
      controllers.delete(controller);
    }
  }

  async function deleteConnection(): Promise<void> {
    if (!connectionId) return;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), DELETE_TIMEOUT_MS);
    try {
      const response = await fetchFn(url, {
        method: "DELETE",
        headers: await headers({ [HEADER_CONNECTION_ID]: connectionId }),
        credentials: options.credentials,
        signal: timeout.signal,
      });
      await response.body?.cancel().catch(() => {});
    } catch {
      // The server drops connections nobody listens to on its own.
    } finally {
      clearTimeout(timer);
    }
  }

  // --- First message: decides the way ---------------------------------------------------------

  async function sendFirst(message: JsonRpcMessage): Promise<void> {
    const controller = track();
    let response: Response;
    try {
      response = await post(message, {}, controller.signal);
    } catch (err) {
      controllers.delete(controller);
      throw err;
    }
    const id = response.ok ? response.headers.get(HEADER_CONNECTION_ID) : null;
    if (id) {
      mode = "streams";
      connectionId = id;
      try {
        await connect(message, response);
      } finally {
        controllers.delete(controller);
      }
      return;
    }
    // A failure (a wrong key, say) decides nothing: `initialize` may be sent again.
    if (response.ok) mode = "replies";
    await handleReply(message, response, controller);
  }

  return {
    get connectionId() {
      return connectionId;
    },
    closed: closedPromise,
    async send(message) {
      if (closed) throw new Error("ACP HTTP transport is closed");
      while (mode === "unknown" && firstPost) await firstPost.catch(() => {});
      if (closed) throw new Error("ACP HTTP transport is closed");
      if (mode === "streams") return sendConnected(message);
      if (mode === "replies") return sendWithReply(message);
      const first = sendFirst(message);
      firstPost = first;
      try {
        await first;
      } finally {
        if (firstPost === first) firstPost = undefined;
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
      shutDown("closed");
    },
  };
}
