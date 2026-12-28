import type { AcpTransport, JsonRpcMessage } from "./protocol.js";
import { callSafely } from "./callbacks.js";

/** From this client's side: `sent` to the agent, `received` from it. */
export type LogDirection = "sent" | "received";

/** One message, as it went over the transport. */
export interface LoggedMessage {
  /** Counts up: the order of the messages, also of those in the same millisecond. */
  id: number;
  /** Milliseconds since 1970. */
  at: number;
  direction: LogDirection;
  /** The message as JSON: later changes to the object don't show. */
  json: string;
}

/**
 * What belongs together: a request with its answer, a notification (chunks of a stream that follow
 * each other are one entry), or a connection starting and ending.
 */
export interface LogEntry {
  /** Counts up; also over `clear()`. */
  readonly id: number;
  readonly at: number;
  /** Of the first message; `null` for the connection. */
  readonly direction: LogDirection | null;
  /** The method, `response` for an answer whose request is not in the log, `connect` or `closed`. */
  readonly method: string;
  /** What tells it from others of the method, e.g. the kind of a `session/update`. */
  readonly detail: string;
  /** The messages: one, a request and its answer, or the chunks. */
  readonly messages: readonly LoggedMessage[];
  /** Of a request: it waits for its answer. `false` without `ms`: none came before the connection ended. */
  readonly open?: boolean;
  /** From a request to its answer, in milliseconds. */
  readonly ms?: number;
  /**
   * The error of the answer, of the turn or tool call that an update ends, why the message could not be
   * sent, or why the connection closed.
   */
  readonly error?: string;
}

export interface MessageLogOptions {
  /** How many messages are kept; the oldest entries go first. Default 2000. */
  maxMessages?: number;
  /** How many characters of JSON are kept (images are long). Default 20 million. */
  maxChars?: number;
}

type Json = Record<string, unknown>;
type MutableEntry = { -readonly [K in keyof LogEntry]: LogEntry[K] } & { messages: LoggedMessage[]; group?: string };

const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/** Longer details are cut: the message has all of it. */
const DETAIL_CHARS = 200;
const words = (...parts: unknown[]) =>
  parts
    .filter((p) => typeof p === "string" && p)
    .join(" ")
    .slice(0, DETAIL_CHARS);

/** What tells a message from others of its method. */
function describe(method: string, params: unknown): string {
  if (!isRecord(params)) return "";
  if (method === "session/update" && isRecord(params.update)) {
    const u = params.update;
    // The error of an entry says the rest.
    return words(
      u.sessionUpdate,
      u.title ?? u.toolCallId,
      u.state,
      u.status !== "failed" && u.status,
      u.stopReason !== "error" && u.stopReason,
    );
  }
  if (method === "session/prompt" && Array.isArray(params.prompt)) {
    return words(...params.prompt.map((block) => (isRecord(block) ? (block.text ?? `[${block.type}]`) : "")));
  }
  if (method === "mcp/message") return words(params.method, isRecord(params.params) ? params.params.name : undefined);
  if (method === "session/set_config_option") return words(params.configId, String(params.value));
  if (method === "session/request_permission") {
    const call = isRecord(params.subject) ? params.subject.toolCall : params.toolCall;
    return words(params.title ?? (isRecord(call) ? call.title : undefined));
  }
  return "";
}

const errorOf = (error: unknown) => (isRecord(error) ? words(error.message) || "error" : undefined);

/** What went wrong by an update: the turn, or a tool call. */
function updateError(method: string, params: unknown): string | undefined {
  if (method !== "session/update" || !isRecord(params) || !isRecord(params.update)) return undefined;
  const { stopReason, status, error } = params.update;
  if (stopReason === "error") return errorOf(error) ?? "error";
  return status === "failed" ? "failed" : undefined;
}

/** The error in an answer: JSON-RPC's, or the one an MCP server gave (`mcp/message` answers `{ error }`). */
function answerError({ error, result }: Json, method?: string): string | undefined {
  return errorOf(error ?? (method === "mcp/message" && isRecord(result) ? result.error : undefined));
}

/** Chunks with the same group that follow each other are one entry. */
function chunkGroup(direction: LogDirection, method: string, params: unknown): string | undefined {
  if (method !== "session/update" || !isRecord(params) || !isRecord(params.update)) return undefined;
  const { sessionUpdate, toolCallId, messageId } = params.update;
  if (typeof sessionUpdate !== "string" || !sessionUpdate.endsWith("_chunk")) return undefined;
  return JSON.stringify([direction, params.sessionId, sessionUpdate, toolCallId, messageId]);
}

/**
 * Records the raw messages of the transports it taps, for a debug view:
 *
 * ```ts
 * const log = new MessageLog();
 * const client = new AcpClient(log.tap(createWebSocketTransport(url)));
 * log.subscribe(() => console.log(log.entries.at(-1)));
 * ```
 *
 * The client translates for ACP v1 agents above the transport: the log has what the agent said.
 */
export class MessageLog {
  readonly #maxMessages: number;
  readonly #maxChars: number;
  readonly #listeners = new Set<() => void>();
  #entries: MutableEntry[] = [];
  /** The last id given to an entry or a message. */
  #lastId = 0;
  #messages = 0;
  #chars = 0;

  constructor(options: MessageLogOptions = {}) {
    this.#maxMessages = options.maxMessages ?? 2000;
    this.#maxChars = options.maxChars ?? 20_000_000;
  }

  /** The entries, oldest first. The array and its entries change with the log. */
  get entries(): readonly LogEntry[] {
    return this.#entries;
  }

  /** Calls `listener` after every change; returns its removal. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  clear(): void {
    this.#entries = [];
    this.#messages = 0;
    this.#chars = 0;
    this.#changed();
  }

  /** The messages as JSON lines, `{ at, direction, message }`; see `redactSecrets`. */
  toJsonLines(entries: readonly LogEntry[] = this.#entries): string {
    const messages = entries.flatMap((entry) => entry.messages).sort((a, b) => a.id - b.id);
    const line = ({ at, direction, json }: LoggedMessage) =>
      JSON.stringify({ at: new Date(at).toISOString(), direction, message: redactSecrets(JSON.parse(json)) });
    return messages.map(line).join("\n");
  }

  /** The transport, with its messages recorded. */
  tap(inner: AcpTransport): AcpTransport {
    /** Requests of this connection without an answer, by who asked and the id. */
    const open = new Map<string, MutableEntry>();
    /** Several handlers get the same message: this listens once for all of them. */
    const handlers = new Set<{ handler: (message: JsonRpcMessage) => void }>();
    let stop: (() => void) | null = null;
    const receive = (message: JsonRpcMessage) => {
      this.#record("received", message, open);
      for (const { handler } of [...handlers]) callSafely(handler, message);
    };
    let closed = false;
    const end = (reason?: unknown) => {
      if (closed) return;
      closed = true;
      for (const entry of open.values()) entry.open = false;
      open.clear();
      const error = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : undefined;
      this.#add({ direction: null, method: "closed", detail: "", messages: [], ...(error ? { error } : {}) });
    };
    this.#add({ direction: null, method: "connect", detail: "", messages: [] });
    inner.onClose?.(end);
    return {
      get ready() {
        return inner.ready;
      },
      send: (message) => {
        // First: an agent in this page answers before `send` returns.
        const entry = this.#record("sent", message, open);
        const failed = (err: unknown) => {
          if (!entry || entry.error || entry.ms !== undefined) return;
          entry.error = `not sent: ${err instanceof Error ? err.message : String(err)}`;
          if (entry.open) entry.open = false;
          this.#changed();
        };
        try {
          const sending = inner.send(message);
          if (sending) sending.catch(failed);
          return sending;
        } catch (err) {
          failed(err);
          throw err;
        }
      },
      onMessage: (handler) => {
        const added = { handler };
        handlers.add(added);
        stop ??= inner.onMessage(receive);
        return () => {
          handlers.delete(added);
          if (handlers.size > 0) return;
          stop?.();
          stop = null;
        };
      },
      ...(inner.onClose ? { onClose: (handler: (reason?: unknown) => void) => inner.onClose!(handler) } : {}),
      close: () => {
        end(); // before the transport says so: closed by this client, which is no error
        inner.close();
      },
    };
  }

  /** Returns the entry the message is in; nothing for what can't be JSON (no transport can send that either). */
  #record(direction: LogDirection, raw: JsonRpcMessage, open: Map<string, MutableEntry>): MutableEntry | undefined {
    let json: string;
    try {
      json = JSON.stringify(raw);
    } catch {
      return undefined;
    }
    const message: LoggedMessage = { id: ++this.#lastId, at: Date.now(), direction, json };
    const { id, method, params } = raw as { id?: unknown; method?: unknown; params?: unknown };
    this.#messages += 1;
    this.#chars += json.length;
    if (typeof method === "string") {
      const group = chunkGroup(direction, method, params);
      const last = this.#entries.at(-1);
      if (group && last?.group === group) {
        last.messages.push(message);
        this.#changed();
        return last;
      }
      const request = id !== undefined;
      const error = updateError(method, params);
      const entry = this.#add({
        direction,
        method,
        detail: describe(method, params),
        messages: [message],
        ...(request ? { open: true } : {}),
        ...(group ? { group } : {}),
        ...(error ? { error } : {}),
      });
      if (request) open.set(`${direction} ${JSON.stringify(id)}`, entry);
      return entry;
    }
    // An answer: to a request from the other side. That one may have been cleared, or be too old for the log.
    const key = `${direction === "sent" ? "received" : "sent"} ${JSON.stringify(id)}`;
    const request = open.get(key);
    open.delete(key);
    const error = answerError(raw as unknown as Json, request?.method);
    if (request && this.#entries.includes(request)) {
      request.messages.push(message);
      request.open = false;
      request.ms = message.at - request.at;
      if (error) request.error = error;
      this.#changed();
      return request;
    }
    const detail = request ? words(request.method, request.detail) : "";
    return this.#add({ direction, method: "response", detail, messages: [message], ...(error ? { error } : {}) });
  }

  #add(entry: Omit<MutableEntry, "id" | "at">): MutableEntry {
    const added = { ...entry, id: ++this.#lastId, at: entry.messages[0]?.at ?? Date.now() };
    this.#entries.push(added);
    this.#changed();
    return added;
  }

  /** Drops what is too much, oldest first, and says that something changed. */
  #changed(): void {
    while (this.#entries.length > 0 && (this.#messages > this.#maxMessages || this.#chars > this.#maxChars)) {
      const first = this.#entries[0]!;
      // Of a stream only its first chunk goes, a request goes with its answer.
      const gone = first.group ? first.messages.splice(0, 1) : first.messages;
      if (!first.group || first.messages.length === 0) this.#entries.shift();
      this.#messages -= gone.length;
      for (const { json } of gone) this.#chars -= json.length;
    }
    for (const listener of [...this.#listeners]) callSafely(listener);
  }
}

/** Names that end like a credential's: `x-api-key`, `accessToken`, `client_secret`; not MCP's `progressToken`. */
const SECRET_KEY =
  /((?<!progress)token|secret|password|passwd|api[-_]?key|private[-_]?key|secret[-_]?key|authorization|cookie)$/i;
const REDACTED = "[redacted]";

/**
 * A copy without the values of fields that usually hold credentials: names that end like
 * `authorization`, `apiKey`, `access_token` or `password`, and every value in `headers` and `env`
 * (MCP servers have theirs there). Secrets in other places (a prompt, a file, a command line, a URL,
 * JSON inside a text) stay.
 */
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!isRecord(value)) return value;
  // A name and a value, as ACP writes headers, variables and options.
  const named = typeof value.name === "string" && SECRET_KEY.test(value.name);
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      if (key === "headers" || key === "env") return [key, redactValues(v)];
      if (SECRET_KEY.test(key) || (named && key === "value")) return [key, redactValue(v)];
      return [key, redactSecrets(v)];
    }),
  );
}

/** Not `null` and booleans, which say whether there is one, and not objects: a tool's schema has fields named so. */
function redactValue(value: unknown): unknown {
  if (typeof value === "string" || typeof value === "number") return REDACTED;
  return Array.isArray(value) ? value.map(redactValue) : redactSecrets(value);
}

/** Headers or variables, as `{ name: value }`, `[{ name, value }]`, `[[name, value]]` or `["NAME=value"]`. */
function redactValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((v) => {
      if (Array.isArray(v)) return [v[0], ...v.slice(1).map(redactValue)];
      if (isRecord(v) && "value" in v) return { ...(redactSecrets(v) as Json), value: REDACTED };
      return redactValues(v);
    });
  }
  if (!isRecord(value)) return redactValue(value);
  return Object.fromEntries(Object.entries(value).map(([name, v]) => [name, redactValue(v)]));
}
