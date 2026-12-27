import type { AcpTransport, FetchLike, JsonRpcId, JsonRpcMessage } from "./protocol.js";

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
export function createWebSocketTransport(url: string, options: WebSocketTransportOptions = {}): AcpTransport {
  const WS =
    options.WebSocket ??
    (globalThis.WebSocket as unknown as
      (new (url: string, protocols?: string | string[]) => WebSocketLike) | undefined);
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
        reject(ev instanceof Error ? ev : new Error(`Failed to open ACP WebSocket connection to ${url}`));
      }
    });
    socket.addEventListener("close", (ev) => {
      if (!settled) {
        settled = true;
        reject(new Error(`ACP WebSocket closed before open (code ${ev.code ?? 1006})`));
      }
    });
  });
  // An unawaited `ready` must not crash the process if the socket closes or fails before opening.
  ready.catch(() => {});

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
  /**
   * Static HTTP headers (e.g. `{ "X-API-Key": "..." }` or `{ Authorization: "Bearer ..." }`).
   * Like every header of a `fetch`, they go along when the server redirects a request.
   */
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
/** Statuses meaning the server rejected the credentials. */
const UNAUTHORIZED = new Set([401, 403]);
/** Statuses meaning the server does not know what the request names (connection or session). */
const GONE = new Set([404, 410]);
const DELETE_TIMEOUT_MS = 10_000;

type Json = Record<string, unknown>;

const isJsonObject = (value: unknown): value is Json =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const sessionIdIn = (value: unknown): string | undefined =>
  isJsonObject(value) && typeof value.sessionId === "string" ? value.sessionId : undefined;

/** The session whose turn a `session/update` with these params ends. */
const idleSession = (params: unknown): string | undefined =>
  isJsonObject(params) &&
  isJsonObject(params.update) &&
  params.update.sessionUpdate === "state_update" &&
  params.update.state === "idle"
    ? sessionIdIn(params)
    : undefined;

/**
 * Whether the turn goes on after this `session/prompt` result: a v2 agent acknowledges the prompt at
 * once, with the message's id. A v1 agent answers when the turn is over, some without `stopReason`.
 */
const turnGoesOn = (result: unknown): boolean =>
  isJsonObject(result) && typeof result.messageId === "string" && !("stopReason" in result);

/** A JSON-RPC id as a map key (`1` and `"1"` are different ids). */
const idKey = (id: unknown): string | undefined =>
  typeof id === "number" ? `n:${id}` : typeof id === "string" ? `s:${id}` : undefined;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const closedError = () => new Error("ACP HTTP transport is closed");

/** Resolves once `promise` has settled, or after `ms` (without keeping a process alive longer). */
function settledWithin(promise: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (!promise) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    void promise
      .catch(() => {})
      .then(() => {
        clearTimeout(timer);
        resolve();
      });
  });
}

/** Hands each `data:` event of an SSE body to `onMessage` as it arrives; ends with the body. */
async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onMessage: (message: JsonRpcMessage) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  // The unfinished line, in pieces: a long line (an image in an update) is joined once.
  let pending: string[] = [];
  // A chunk ended in CR: a LF at the start of the next one belongs to it.
  let skipLf = false;
  let data: string[] = [];
  let finished = false;
  const lineEnd = /\r\n|\r|\n/g;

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
  /** Only the new text is scanned; a CR ends its line at once. */
  const feed = (text: string) => {
    if (skipLf && text) {
      skipLf = false;
      if (text.startsWith("\n")) text = text.slice(1);
    }
    let start = 0;
    lineEnd.lastIndex = 0;
    for (let m = lineEnd.exec(text); m; m = lineEnd.exec(text)) {
      pending.push(text.slice(start, m.index));
      const complete = pending.join("");
      pending = [];
      start = m.index + m[0].length;
      if (m[0] === "\r" && start === text.length) skipLf = true;
      line(complete);
    }
    if (start < text.length) pending.push(text.slice(start));
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      feed(decoder.decode(value, { stream: true }));
    }
    finished = true;
    feed(decoder.decode());
    if (pending.length > 0) line(pending.join(""));
    dispatch();
  } finally {
    // Ended early (an error, a listener that threw): let the server's response go.
    if (!finished) void reader.cancel().catch(() => {});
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
 *   session (`Acp-Session-Id`), opened when an answer names a new session or with the first
 *   message for one (`session/resume`, `session/load`); any number of sessions share the
 *   connection. POSTs are sent one at a time, in order, and answered with an empty 202; they
 *   do not wait for a session's stream to open (the server keeps a stream's messages until it
 *   is read). The answer to an agent request carries the session of the stream that brought
 *   the request. ACP cannot resume a stream yet (no event ids), so a stream that ends while the
 *   transport is open costs what was in flight: the connection's stream, or a session's while
 *   a turn runs in it, closes the transport with the reason (a lost message could leave the
 *   turn waiting forever; reconnect with a new transport and `session/resume`). A session's
 *   stream that ends or is refused while the session is idle fails only that session's pending
 *   requests, and its next message opens the stream again; after `session/close` or
 *   `session/delete` the transport stops reading it. `close()` ends the streams and sends
 *   `DELETE`, which ends the connection and any turn running in it (see `closed`). In a
 *   browser on another origin the server has to expose the header
 *   (`Access-Control-Expose-Headers: Acp-Connection-Id`).
 * - **Replies in the POST's response** (earlier drafts; servers that answer this way): each
 *   message is POSTed with `Accept: text/event-stream, application/json` and its replies come
 *   in that response, as JSON or as SSE events dispatched as they arrive (so `session/update`
 *   notifications stream in before the final response). A request whose response has none for
 *   it fails, and when the last response that could bring a running turn's end is over, that turn
 *   ends with an error (an `idle` with the `stopReason` `error`); other sessions go on. An `Acp-Session-Id` / `Mcp-Session-Id` header from the
 *   server is sent back on later requests.
 */
export function createHttpSseTransport(url: string, options: HttpSseTransportOptions = {}): HttpSseTransport {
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

  /** Decided once the first message has been answered and handled. */
  let mode: "unknown" | "streams" | "replies" = "unknown";
  let firstPost: Promise<void> | undefined;

  // Replies in the POST's response
  let replySessionId: string | undefined;
  /** The responses still being read, and the session each belongs to, when the request named one. */
  const openReplies = new Set<{ sessionId?: string }>();

  // Streamable HTTP
  let connectionId: string | undefined;
  let postQueue: Promise<void> = Promise.resolve();
  interface SessionStream {
    controller: AbortController;
    /** Set when the transport ended the stream itself (the session was closed). */
    dropped: boolean;
  }
  const sessionStreams = new Map<string, SessionStream>();
  /** The client's requests still to be answered, and the session each belongs to. */
  const pendingRequests = new Map<string, { id: JsonRpcId; method: string; sessionId?: string }>();
  /** Agent requests still to be answered, by the session of the stream that brought them. */
  const agentRequestSessions = new Map<string, string | undefined>();
  /** Sessions with a turn running (from the prompt's acknowledgement until `idle`). */
  const runningSessions = new Set<string>();

  function dispatch(msg: JsonRpcMessage): void {
    if (closed) return;
    for (const cb of messageListeners) cb(msg);
  }

  function errorResponse(id: JsonRpcId, text: string, status?: number): JsonRpcMessage {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: status ? -32000 - status : -32000, message: text },
    };
  }

  /** Answers a request that could not be delivered with a JSON-RPC error; false for others. */
  function failRequest(message: JsonRpcMessage, text: string, status?: number): boolean {
    if (!("method" in message) || !("id" in message) || message.id === undefined) return false;
    const key = idKey(message.id);
    if (key) pendingRequests.delete(key);
    dispatch(errorResponse(message.id, text, status));
    return true;
  }

  function shutDown(reason: string): void {
    if (closed) return;
    closed = true;
    for (const c of controllers) c.abort();
    controllers.clear();
    sessionStreams.clear();
    // A connection id may still arrive with the first POST's answer: wait for it (bounded,
    // in case a custom fetch ignores the abort).
    void settledWithin(firstPost, DELETE_TIMEOUT_MS).then(deleteConnection).finally(resolveClosed);
    for (const cb of closeListeners) cb(reason);
  }

  async function headers(extra: Record<string, string>): Promise<Record<string, string>> {
    const dynamicHeaders = options.getHeaders ? await options.getHeaders() : {};
    if (closed) throw closedError();
    return { ...options.headers, ...dynamicHeaders, ...extra };
  }

  /** A controller close() aborts (already aborted once the transport is closed). */
  function track(): AbortController {
    const controller = new AbortController();
    if (closed) controller.abort();
    else controllers.add(controller);
    return controller;
  }

  function release(controller: AbortController): void {
    controllers.delete(controller);
  }

  async function post(message: JsonRpcMessage, extra: Record<string, string>, signal: AbortSignal): Promise<Response> {
    const requestHeaders = await headers(extra);
    return fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
        ...requestHeaders,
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

  /**
   * A response is over. Only one of the session itself or of no session could still bring the end of
   * its running turn: without one, nothing would ever settle the turn, so it ends here.
   */
  function replyOver(reply: { sessionId?: string }, reason: string): void {
    openReplies.delete(reply);
    for (const sessionId of runningSessions) {
      if ([...openReplies].some((r) => !r.sessionId || r.sessionId === sessionId)) continue;
      runningSessions.delete(sessionId);
      const error = { code: -32000, message: reason };
      const update = { sessionUpdate: "state_update", state: "idle", stopReason: "error", error };
      dispatch({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
    }
  }

  async function handleReply(message: JsonRpcMessage, response: Response, controller: AbortController): Promise<void> {
    const sessionId = "method" in message ? sessionIdIn(message.params) : undefined;
    const reply = { sessionId };
    openReplies.add(reply);
    // An open SSE body keeps its controller registered until it ends, so close() can abort it.
    let streaming = false;
    try {
      const returnedSessionId = response.headers.get(HEADER_SESSION_ID) ?? response.headers.get("mcp-session-id");
      if (returnedSessionId) replySessionId = returnedSessionId;

      if (!response.ok) {
        const failure = await httpFailure(response);
        if (failRequest(message, failure, response.status)) return;
        throw new Error(failure);
      }

      const requestId = "method" in message && "id" in message ? idKey(message.id) : undefined;
      let answered = false;
      let idle = false;
      const deliver = (msg: JsonRpcMessage) => {
        if ("method" in msg) {
          const ended = msg.method === "session/update" ? idleSession(msg.params) : undefined;
          if (ended) {
            runningSessions.delete(ended);
            idle ||= ended === sessionId;
          }
        } else if (requestId && idKey(msg.id) === requestId) {
          answered = true;
          // The turn of an acknowledged prompt runs until `idle`, which may even come first.
          const result = (msg as { result?: unknown }).result;
          if (isJsonObject(result) && sessionId && "method" in message) {
            const { method } = message;
            if (method === "session/prompt" && !idle && turnGoesOn(result)) runningSessions.add(sessionId);
            if (method === "session/close" || method === "session/delete") runningSessions.delete(sessionId);
          }
        }
        dispatch(msg);
      };
      // Nothing else could bring the answer: a request left without one fails.
      const unanswered = () => {
        if (requestId && !answered && !closed) {
          failRequest(message, "The ACP server's response had no answer to the request");
        }
      };

      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/event-stream") && response.body) {
        // Read without blocking `send()`, so `session/cancel` can go out while a prompt's
        // stream is open.
        streaming = true;
        void readSseStream(response.body, deliver)
          .then(
            () => {
              unanswered();
              replyOver(reply, "The ACP server's response ended before the turn did");
            },
            (err) => {
              if (!closed) failRequest(message, errorText(err));
              replyOver(reply, `The ACP server's response failed before the turn ended: ${errorText(err)}`);
            },
          )
          .finally(() => release(controller));
        return;
      }

      const text = response.status === 204 ? "" : await response.text();
      if (text.trim()) {
        const parsed = JSON.parse(text) as JsonRpcMessage | JsonRpcMessage[];
        for (const item of Array.isArray(parsed) ? parsed : [parsed]) deliver(item);
      }
      unanswered();
    } finally {
      if (!streaming) {
        release(controller);
        replyOver(reply, "The ACP server's response ended before the turn did");
      }
    }
  }

  async function sendWithReply(message: JsonRpcMessage): Promise<void> {
    const controller = track();
    let response: Response;
    try {
      response = await post(message, replySessionId ? { [HEADER_SESSION_ID]: replySessionId } : {}, controller.signal);
    } catch (err) {
      release(controller);
      throw err;
    }
    await handleReply(message, response, controller);
  }

  // --- Streamable HTTP -----------------------------------------------------------------------

  /** A message from the connection's stream (`streamSession` undefined) or a session's. */
  function receive(msg: JsonRpcMessage, streamSession: string | undefined): void {
    if (closed) return;
    const m = msg as unknown as Json;
    const key = idKey(m.id);
    let closedSession: string | undefined;
    if (typeof m.method === "string") {
      // Answered on the stream that asked, whatever the params name.
      if (key) agentRequestSessions.set(key, streamSession);
      if (m.method === "session/update" && isJsonObject(m.params)) {
        const update = m.params.update;
        const sessionId = sessionIdIn(m.params);
        if (sessionId && isJsonObject(update) && update.sessionUpdate === "state_update") {
          if (update.state === "idle") runningSessions.delete(sessionId);
          else runningSessions.add(sessionId);
        }
      }
    } else if (key) {
      const request = pendingRequests.get(key);
      pendingRequests.delete(key);
      if (request) {
        // `session/new` or `session/fork` answered: listen before the client asks anything.
        const sessionId = "result" in m ? sessionIdIn(m.result) : undefined;
        if (sessionId) ensureSessionStream(sessionId);
        if (request.sessionId) {
          const ok = "result" in m;
          if (request.method === "session/prompt" && ok) {
            if (turnGoesOn(m.result)) runningSessions.add(request.sessionId);
            else runningSessions.delete(request.sessionId);
          }
          if ((request.method === "session/close" || request.method === "session/delete") && ok) {
            closedSession = request.sessionId;
          }
        }
      }
    }
    dispatch(msg);
    if (closedSession) dropSessionStream(closedSession);
  }

  /** The session's stream: nothing more comes on it. */
  function dropSessionStream(sessionId: string): void {
    const stream = sessionStreams.get(sessionId);
    if (!stream) return;
    stream.dropped = true;
    sessionStreams.delete(sessionId);
    runningSessions.delete(sessionId);
    stream.controller.abort();
    release(stream.controller);
  }

  /** A session's stream ended or was refused without the client closing the session. */
  function sessionStreamLost(sessionId: string, stream: SessionStream, reason: string): void {
    if (closed || stream.dropped) return;
    if (sessionStreams.get(sessionId) === stream) sessionStreams.delete(sessionId);
    // A running turn may have lost its end: nothing would ever settle it.
    if (runningSessions.has(sessionId)) {
      shutDown(reason);
      return;
    }
    // Idle: fail what waits for an answer on it; the session's next message reopens it.
    for (const [key, request] of pendingRequests) {
      if (request.sessionId !== sessionId) continue;
      pendingRequests.delete(key);
      dispatch(errorResponse(request.id, reason));
    }
  }

  /**
   * Opens the connection's stream; settles once the server has accepted it, with a function
   * that starts reading it.
   */
  async function openConnectionStream(): Promise<() => void> {
    const controller = track();
    try {
      const response = await fetchFn(url, {
        method: "GET",
        headers: await headers({
          accept: "text/event-stream",
          [HEADER_CONNECTION_ID]: connectionId!,
        }),
        credentials: options.credentials,
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`ACP connection stream refused: ${await httpFailure(response)}`);
      }
      if (closed) throw closedError();
      const streamBody = response.body;
      return () => {
        void readSseStream(streamBody, (msg) => receive(msg, undefined))
          // The connection's stream ends with the connection; anything else lost messages.
          .then(
            () => shutDown("ACP connection stream ended"),
            (err) => shutDown(`ACP connection stream failed: ${errorText(err)}`),
          )
          .finally(() => release(controller));
      };
    } catch (err) {
      release(controller);
      throw err;
    }
  }

  /** Opens the session's stream unless it is open or opening. Never waits, never throws. */
  function ensureSessionStream(sessionId: string): void {
    if (closed || sessionStreams.has(sessionId)) return;
    const stream: SessionStream = { controller: track(), dropped: false };
    sessionStreams.set(sessionId, stream);
    const scope = `ACP session stream (${sessionId})`;
    void (async () => {
      let response: Response;
      try {
        response = await fetchFn(url, {
          method: "GET",
          headers: await headers({
            accept: "text/event-stream",
            [HEADER_CONNECTION_ID]: connectionId!,
            [HEADER_SESSION_ID]: sessionId,
          }),
          credentials: options.credentials,
          signal: stream.controller.signal,
        });
      } catch (err) {
        release(stream.controller);
        sessionStreamLost(sessionId, stream, `${scope} failed: ${errorText(err)}`);
        return;
      }
      if (!response.ok || !response.body) {
        const reason = `${scope} refused: ${await httpFailure(response)}`;
        release(stream.controller);
        if (UNAUTHORIZED.has(response.status)) shutDown(reason);
        else sessionStreamLost(sessionId, stream, reason);
        return;
      }
      try {
        await readSseStream(response.body, (msg) => receive(msg, sessionId));
        sessionStreamLost(sessionId, stream, `${scope} ended`);
      } catch (err) {
        sessionStreamLost(sessionId, stream, `${scope} failed: ${errorText(err)}`);
      } finally {
        release(stream.controller);
      }
    })();
  }

  /** `initialize` answered with a connection id: listen on the connection, then answer. */
  async function connect(message: JsonRpcMessage, response: Response): Promise<void> {
    let result: unknown;
    try {
      result = JSON.parse(await response.text());
    } catch {
      result = undefined;
    }
    if (closed) throw closedError();
    if (!isJsonObject(result)) {
      failRequest(message, "ACP initialize response was not a JSON-RPC message");
      shutDown("ACP initialize response was not a JSON-RPC message");
      return;
    }
    let startReading: () => void;
    try {
      startReading = await openConnectionStream();
    } catch (err) {
      if (closed) throw err;
      failRequest(message, errorText(err));
      shutDown(errorText(err));
      return;
    }
    mode = "streams";
    // The answer first: what the stream brings comes after it.
    receive(result as unknown as JsonRpcMessage, undefined);
    startReading();
  }

  /** The session a client message belongs to (its POST carries that `Acp-Session-Id`). */
  function sessionOf(message: JsonRpcMessage): string | undefined {
    const m = message as unknown as Json;
    if (typeof m.method !== "string") {
      // An answer to an agent request: the session of the stream that brought it.
      const key = idKey(m.id);
      if (!key) return undefined;
      const sessionId = agentRequestSessions.get(key);
      agentRequestSessions.delete(key);
      return sessionId;
    }
    if (m.method === "$/cancel_request" && isJsonObject(m.params)) {
      const key = idKey(m.params.requestId);
      return key ? pendingRequests.get(key)?.sessionId : undefined;
    }
    return sessionIdIn(m.params);
  }

  function sendConnected(message: JsonRpcMessage): Promise<void> {
    const sessionId = sessionOf(message);
    const m = message as unknown as Json;
    const key = typeof m.method === "string" ? idKey(m.id) : undefined;
    if (key) {
      pendingRequests.set(key, {
        id: m.id as JsonRpcId,
        method: m.method as string,
        ...(sessionId ? { sessionId } : {}),
      });
    }
    // One at a time: the server sees messages in the order the client wrote them (a
    // `session/cancel` after its prompt, a permission answer before the next request).
    const next = postQueue.then(() => postConnected(message, sessionId, key));
    postQueue = next.catch(() => {});
    return next;
  }

  async function postConnected(
    message: JsonRpcMessage,
    sessionId: string | undefined,
    key: string | undefined,
  ): Promise<void> {
    if (closed) throw closedError();
    // Failed while it waited (its session's stream was lost): not sent.
    if (key && !pendingRequests.has(key)) return;
    // Opened alongside, not awaited: the server keeps the stream's messages until it is read.
    if (sessionId) ensureSessionStream(sessionId);
    const controller = track();
    try {
      let response: Response;
      try {
        response = await post(
          message,
          {
            [HEADER_CONNECTION_ID]: connectionId!,
            ...(sessionId ? { [HEADER_SESSION_ID]: sessionId } : {}),
          },
          controller.signal,
        );
      } catch (err) {
        if (key) pendingRequests.delete(key);
        throw closed ? closedError() : err;
      }
      if (response.ok) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      const failure = await httpFailure(response);
      const answered = failRequest(message, failure, response.status);
      // 404 / 410 for a session's message: the session is unknown, the connection may be
      // fine (if it is gone, its stream ends).
      if (UNAUTHORIZED.has(response.status) || (GONE.has(response.status) && !sessionId)) {
        shutDown(`ACP connection refused by the server: ${failure}`);
      }
      if (!answered) throw new Error(failure);
    } finally {
      release(controller);
    }
  }

  async function deleteConnection(): Promise<void> {
    if (!connectionId) return;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), DELETE_TIMEOUT_MS);
    try {
      const dynamicHeaders = options.getHeaders ? await options.getHeaders() : {};
      const response = await fetchFn(url, {
        method: "DELETE",
        headers: { ...options.headers, ...dynamicHeaders, [HEADER_CONNECTION_ID]: connectionId },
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
      release(controller);
      throw closed ? closedError() : err;
    }
    const id = response.ok ? response.headers.get(HEADER_CONNECTION_ID) : null;
    if (id) {
      // Known before anything else, so a close() from here on deletes the connection.
      connectionId = id;
      try {
        await connect(message, response);
      } finally {
        release(controller);
      }
      return;
    }
    if (closed) {
      release(controller);
      throw closedError();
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
      if (closed) throw closedError();
      while (mode === "unknown" && firstPost) await firstPost.catch(() => {});
      if (closed) throw closedError();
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
