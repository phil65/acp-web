/// <reference lib="esnext.disposable" preserve="true" />
import { MessageParts } from "./message-parts.js";
import {
  AcpError,
  PROTOCOL_VERSION,
  REQUEST_CANCELLED,
  addUsage,
  findModelOption,
  type AcpTransport,
  type AgentCapabilities,
  type CancelRequestNotification,
  type ClientCapabilities,
  type CloseSessionResponse,
  type CompleteElicitationNotification,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type IdleStateUpdate,
  type Implementation,
  type InitialSessionConfigOption,
  type InitializeResponse,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type McpHandlerLike,
  type McpRequestContext,
  type McpServer,
  type McpServerAcp,
  type MessageMcpResponse,
  type Meta,
  type NewSessionResponse,
  type PermissionOption,
  type PromptDelivery,
  type PromptResponse,
  type QuotaStatusResponse,
  type ReplayFrom,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionOptionsResponse,
  type SessionUpdate,
  type SessionUpdateNotification,
  type SetSessionConfigOptionResponse,
  type StopReason,
  type SystemPrompt,
  type ToolCallContent,
  type ToolCallStatus,
  type ToolCallUpdate,
  type ToolKind,
  type Usage,
} from "./protocol.js";
import { callSafely } from "./callbacks.js";
import {
  DECISIONS_CAPABILITY,
  DECISIONS_METHOD,
  DECISION_MODELS_METHOD,
  answerDecisionsMethod,
  toDecisionProvider,
  type DecisionModelInfo,
  type DecisionProvider,
  type DecisionQuestions,
  type DecisionRequest,
  type DecisionResponse,
  type DecisionSource,
} from "./decisions.js";
import { isV1ModelOrModeConfigId, wrapV1CompatTransport } from "./v1-compat.js";
import { VERSION } from "./version.js";

/** Second argument of the handlers that answer an agent's request. */
export interface AgentRequestContext {
  /**
   * Aborted when the question is over without an answer: the agent withdrew it
   * (`$/cancel_request`), a v1 agent's turn was cancelled, or the connection closed. The client
   * has answered it then (`cancelled` / `cancel`); a handler that shows a dialog closes it.
   */
  signal: AbortSignal;
}

export interface AcpClientOptions {
  clientInfo?: Implementation;
  capabilities?: ClientCapabilities;
  protocolVersion?: number;
  /**
   * Answers the agent's `session/request_permission` requests (e.g. before it runs a shell command
   * or edits a file). Without a handler every request is **rejected**: pass a handler that asks the
   * user, or `approveAllPermissions` to auto-approve explicitly.
   *
   * An agent may only name the tool call (`subject.toolCall.toolCallId`): the handler gets it with
   * everything the agent sent about it before (title, input, diffs), the request's fields applied
   * last.
   */
  onPermissionRequest?: (
    params: RequestPermissionRequest,
    context: AgentRequestContext,
  ) => Promise<RequestPermissionResponse> | RequestPermissionResponse;
  /**
   * Answers the agent's ACP v2 `elicitation/create` requests (structured form or URL input).
   * When provided and `capabilities.elicitation` is not explicitly set, `AcpClient` advertises
   * `{ form: {}, url: {} }` automatically. Without a handler every request is declined.
   */
  onElicitationRequest?: (
    params: CreateElicitationRequest,
    context: AgentRequestContext,
  ) => Promise<CreateElicitationResponse> | CreateElicitationResponse;
  /**
   * Client-side MCP servers exposed to the agent over ACP (`type: "acp"` / `mcp/message`).
   * Each entry gets a unique `serverId` per `AcpClient` and is automatically appended to
   * `session/new` and `session/resume` when the agent advertises `capabilities.session.mcp.acp`.
   */
  mcpServers?: Record<string, McpHandlerLike>;
  /**
   * Independent backend for `client.decide()` and `client.decisionModels()`, separate from the
   * agent's transport: an OpenRouter `DecisionBackend`, a local in-browser provider
   * (`acp-web/decisions/local`), or any `DecisionProvider`. When set, `decide()` and
   * `decisionModels()` route to it regardless of what the connected agent supports.
   * The client does not dispose this provider on `client.dispose()`.
   */
  decisions?: DecisionSource;
}

export interface NewSessionOptions {
  /** Working directory for this session. Must be an absolute path (defaults to `"/"`). */
  cwd?: string;
  additionalDirectories?: string[];
  mcpServers?: McpServer[];
  /**
   * Optional system-level instructions. A plain string is wrapped as
   * `{ mode: "append", content: [{ type: "text", text }] }`.
   * Only sent when the agent advertises `capabilities.session.systemPrompt`.
   */
  systemPrompt?: string | SystemPrompt | null;
  /**
   * Values for the session's config options (model, mode, ...), applied in order. Sent with the
   * request when the agent advertises `capabilities.session.options`; for other agents each
   * entry becomes one `session/set_config_option` after setup. Either way an entry the agent
   * does not know or accept is ignored: the response's `configOptions` say what the session has.
   */
  configOptions?: InitialSessionConfigOption[];
  _meta?: Meta | null;
}

/** What to ask `session/options` about (`AcpClient.sessionOptions`). */
export interface SessionOptionsQuery {
  /** Working directory the session would use. Must be an absolute path (defaults to `"/"`). */
  cwd?: string;
  additionalDirectories?: string[];
  /** An existing session to ask about (what resuming it would return); omit for a new session. */
  sessionId?: string;
  _meta?: Meta | null;
}

/** What `AcpClient.probeSessionOptions` asks about, and how long it may take. */
export interface ProbeSessionOptions extends Omit<SessionOptionsQuery, "sessionId"> {
  /**
   * In a throwaway session, also select every other model once (a number: at most that many;
   * `true`: 30) and report the options each one has: some agents list a model's own options, such
   * as thought levels, only while it is selected. Costs one request per model.
   */
  perModel?: boolean | number;
  /** Time for the whole probe in ms, a pending `initialize` included (default 90000). */
  timeoutMs?: number;
  /** Gives the probe up: it rejects with the signal's reason. */
  signal?: AbortSignal;
}

/** Result of `AcpClient.probeSessionOptions`. */
export interface SessionOptionsProbe {
  /** The config options a new session starts with. */
  configOptions: SessionConfigOption[];
  /** Whether the agent answered `session/options`, or a throwaway `session/new` was needed. */
  source: "session/options" | "session/new";
  /**
   * With `perModel`: all config options as they are with a model selected, by the model's value.
   * Has the default model, and from a throwaway session every other one the agent switched to in
   * time. `session/options` cannot switch models, so with that source it is the default one only.
   */
  byModel?: Record<string, SessionConfigOption[]>;
}

export interface ResumeSessionOptions {
  sessionId: string;
  /** Working directory for this session. Must be an absolute path (defaults to `"/"`). */
  cwd?: string;
  additionalDirectories?: string[];
  mcpServers?: McpServer[];
  replayFrom?: ReplayFrom | null;
  /**
   * Optional system-level instructions. A plain string is wrapped as
   * `{ mode: "append", content: [{ type: "text", text }] }`.
   * Only sent when the agent advertises `capabilities.session.systemPrompt`.
   */
  systemPrompt?: string | SystemPrompt | null;
  /** Values for the session's config options; handled as on `NewSessionOptions.configOptions`. */
  configOptions?: InitialSessionConfigOption[];
  _meta?: Meta | null;
}

export interface PromptOptions {
  /**
   * **UNSTABLE** (ACP RFD #1261): what the agent does with a prompt sent while it works.
   * `"steer"` inserts it into the running turn at the next safe point, `"queue"` holds it until
   * the turn ends and starts a new turn with it. Only values listed in `client.promptDelivery`
   * may be used; another value rejects locally with `AcpError` `-32602` before anything is sent.
   * Omitted: the agent's own behaviour (meant for an idle session).
   */
  delivery?: PromptDelivery;
  /**
   * Withdraws the prompt while it is pending (sent, not yet inserted): aborting sends
   * `$/cancel_request` for its request and `prompt()` rejects with `AcpError` `-32800`
   * (`REQUEST_CANCELLED`); nothing was inserted. Once the message is inserted, aborting has no
   * effect (the turn goes on; stop it with `cancel()`). Already aborted: rejects without sending.
   */
  signal?: AbortSignal;
  /** Called once the agent inserted the message (the `session/prompt` response), with its `messageId`. */
  onInserted?: (messageId: string) => void;
  /** Receives the session updates of this prompt from its insertion until the turn's `idle`. */
  onUpdate?: (update: SessionUpdate) => void;
  idempotencyKey?: string;
  _meta?: Meta | null;
}

function selectPermissionOption(
  params: Pick<RequestPermissionRequest, "options">,
  kinds: readonly string[],
): RequestPermissionResponse {
  const options: PermissionOption[] = Array.isArray(params.options) ? params.options : [];
  for (const kind of kinds) {
    const match = options.find((o) => o.kind === kind && o.optionId);
    if (match) return { outcome: { outcome: "selected", optionId: match.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

/**
 * `onPermissionRequest` handler that approves every request (`allow_once`, else `allow_always`).
 * Only use it when the agent may act without asking, e.g. it can only reach sandboxed tools.
 */
export async function approveAllPermissions(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
  return selectPermissionOption(params, ["allow_once", "allow_always"]);
}

/**
 * `onPermissionRequest` handler that rejects every request (`reject_once`, else `reject_always`,
 * else cancels). This is `AcpClient`'s default when no handler is given.
 */
export async function rejectAllPermissions(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
  return selectPermissionOption(params, ["reject_once", "reject_always"]);
}

/**
 * `onElicitationRequest` handler that declines every elicitation (`{ action: "decline" }`).
 * This is `AcpClient`'s default when no handler is given.
 */
export async function declineAllElicitations(_params: CreateElicitationRequest): Promise<CreateElicitationResponse> {
  return { action: "decline" };
}

export interface CollectedToolCall {
  toolCallId: string;
  name?: string | null;
  title: string;
  kind?: ToolKind | null;
  status: ToolCallStatus;
  rawInput?: unknown;
  rawOutput?: unknown;
  content: ContentBlock[];
  /** The tool call's `diff` content (files it changes, and a patch when the agent sends one). */
  diffs?: ToolCallDiff[];
  /**
   * The sessions it operates on (`session` content), such as the subagent that it stops. Only kept
   * by `AcpSessionStore`.
   */
  sessions?: string[];
}

/** A tool call's `diff` content item. */
export type ToolCallDiff = Extract<ToolCallContent, { type: "diff" }>;

/**
 * Result of `AcpClient.prompt()`: everything the agent did from the insertion of the user message
 * until the turn reported `idle`. For a steered prompt that is the rest of the running turn; for
 * a queued prompt it is the prompt's own turn.
 */
export interface PromptTurnSummary {
  /** The inserted user message's id (the `session/prompt` response). */
  messageId: string;
  stopReason: StopReason;
  /** The text of the agent's messages; a blank line separates two messages. */
  text: string;
  thoughts: string;
  toolCalls: CollectedToolCall[];
  images: { data: string; mimeType: string }[];
  /**
   * What the turn's model calls used: its `token_usage` updates added up, or the idle state's
   * `usage` from an agent that doesn't send those. Only `totalTokens` is always there.
   */
  usage?: Usage;
}

/** `update` applied to what is known of the tool call: omitted fields stay, `null` clears. */
function patchToolCall(known: ToolCallUpdate | undefined, update: ToolCallUpdate): ToolCallUpdate {
  const out: Record<string, unknown> = { ...known };
  for (const [key, value] of Object.entries(update)) {
    if (value === undefined) continue;
    if (value === null) delete out[key];
    else out[key] = value;
  }
  if (known?._meta && update._meta) {
    out._meta = Object.fromEntries(
      Object.entries({ ...known._meta, ...update._meta }).filter(([, value]) => value !== null),
    );
  }
  return out as unknown as ToolCallUpdate;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  /** Sets up a throwaway session (`probeSessionOptions`): the agent's questions about it are cancelled. */
  throwaway?: boolean;
}

const PROBE_TIMEOUT_MS = 90_000;
const PROBE_MAX_MODELS = 30;
/** How long a probe waits for each of its (at most two) clean-up steps, also past its deadline. */
const PROBE_CLEANUP_MS = 2_000;

/** Waits until `promise` settles, however it ends, but no longer than `ms`. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise.catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

let clientInstanceCounter = 0;

function isAbsolutePath(p: string): boolean {
  return /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(p);
}

function normalizeSystemPrompt(input: string | SystemPrompt | null | undefined): SystemPrompt | undefined {
  if (input == null) return undefined;
  if (typeof input === "string") {
    if (!input) return undefined;
    return {
      mode: "append",
      content: [{ type: "text", text: input }],
    };
  }
  return input.content.length > 0 ? input : undefined;
}

/**
 * Unified, transport-agnostic ACP v2 Client for browsers, Web Workers, Node.js, and Bun.
 *
 * Speaks ACP v2 natively and transparently wraps every transport with the v1 compatibility
 * adapter so ACP v1 agents keep working without callers ever seeing v1 wire shapes.
 *
 * Works identically against:
 * - `createByokTransport(...)` (in-browser BYOK OpenRouter / Anthropic / Gemini / OpenAI agent)
 * - `createWebSocketTransport("ws://127.0.0.1:4174")` (local stdio ACP agents via `acp-web bridge`)
 * - `createHttpSseTransport("https://.../api/acp")` (remote ACP Streamable HTTP servers)
 */
export class AcpClient {
  readonly #transport: AcpTransport;
  readonly #clientInfo: Implementation;
  readonly #clientCapabilities: ClientCapabilities;
  readonly #protocolVersion: number;
  readonly #onPermissionRequest?: AcpClientOptions["onPermissionRequest"];
  readonly #onElicitationRequest?: AcpClientOptions["onElicitationRequest"];
  /** The agent's questions the app is answering, by request id; aborted when one is withdrawn. */
  readonly #openQuestions = new Map<string | number, AbortController>();
  readonly #mcpServersById = new Map<string, { name: string; handler: McpHandlerLike }>();
  readonly #mcpServerDefs: McpServerAcp[] = [];

  #initializeResponse?: InitializeResponse;
  /** The `initialize` that is under way, for a probe started meanwhile. */
  #initializing?: Promise<InitializeResponse>;
  #nextId = 1;
  #disposed = false;
  /** The transport closed or the client was disposed: no request gets an answer any more. */
  #closed = false;
  /**
   * Sessions of `probeSessionOptions`, which the client's listeners and handlers never hear of.
   * Kept after the session ended: Antigravity sends an update after its `session/close` response.
   */
  readonly #throwawaySessions = new Set<string>();
  readonly #pending = new Map<string | number, PendingRequest>();
  /** Tool calls that have not finished, by session: a permission request may only name one. */
  readonly #openToolCalls = new Map<string, Map<string, ToolCallUpdate>>();
  readonly #activeTurnRejecters = new Set<(err: Error) => void>();
  readonly #updateListeners = new Set<(notification: SessionUpdateNotification) => void>();
  readonly #notificationListeners = new Set<(method: string, params: unknown) => void>();
  readonly #closeListeners = new Set<(error: AcpError) => void>();
  readonly #quotaListeners = new Set<(snapshot: QuotaStatusResponse) => void>();
  readonly #elicitationCompleteListeners = new Set<(notification: CompleteElicitationNotification) => void>();
  #decisions: DecisionProvider | null = null;
  readonly #openDecisions = new Set<{ abort: () => void; reject: (err: Error) => void }>();
  #quota: QuotaStatusResponse | null = null;
  readonly #unsubMessage: () => void;
  readonly #unsubClose?: () => void;

  constructor(transport: AcpTransport, options: AcpClientOptions = {}) {
    this.#transport = wrapV1CompatTransport(transport);
    this.#clientInfo = options.clientInfo ?? { name: "acp-web", version: VERSION };
    const baseCaps = options.capabilities ?? {};
    this.#clientCapabilities =
      options.onElicitationRequest && baseCaps.elicitation === undefined
        ? { ...baseCaps, elicitation: { form: {}, url: {} } }
        : baseCaps;
    this.#protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
    this.#onPermissionRequest = options.onPermissionRequest;
    this.#onElicitationRequest = options.onElicitationRequest;
    this.#decisions = options.decisions ? toDecisionProvider(options.decisions) : null;

    const clientSeq = ++clientInstanceCounter;
    let serverIdx = 0;
    for (const [name, handler] of Object.entries(options.mcpServers ?? {})) {
      const serverId =
        typeof globalThis.crypto?.randomUUID === "function"
          ? globalThis.crypto.randomUUID()
          : `acp-mcp-${clientSeq}-${++serverIdx}`;
      this.#mcpServersById.set(serverId, { name, handler });
      this.#mcpServerDefs.push({ type: "acp", name, serverId });
    }

    this.#unsubMessage = this.#transport.onMessage((msg) => {
      // A reply that cannot be sent (transport closed meanwhile) must not become an unhandled rejection.
      this.#handleIncoming(msg).catch(() => {});
    });
    this.#unsubClose = this.#transport.onClose?.((reason) => {
      this.#closed = true;
      const err = new AcpError(
        -32000,
        reason instanceof Error
          ? reason.message
          : typeof reason === "string" && reason
            ? reason
            : "ACP transport closed",
      );
      this.#rejectAllPending(err);
      const listeners = [...this.#closeListeners];
      this.#closeListeners.clear();
      for (const listener of listeners) listener(err);
    });
  }

  /** Whether the connection is gone: the transport closed or `dispose()` was called. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Calls `listener` once when the transport closes by itself (not on `dispose()`), with the reason.
   * The client is of no use then: connect with a new one and `resumeSession()`.
   */
  onClose(listener: (error: AcpError) => void): () => void {
    this.#closeListeners.add(listener);
    return () => {
      this.#closeListeners.delete(listener);
    };
  }

  /** The agent's full `InitializeResponse`, available after `initialize()` resolves. */
  get initializeResponse(): InitializeResponse | undefined {
    return this.#initializeResponse;
  }

  /** The agent's implementation metadata (`InitializeResponse.info`). */
  get agentInfo(): Implementation | undefined {
    return this.#initializeResponse?.info;
  }

  /** The agent's advertised capabilities (`InitializeResponse.capabilities`). */
  get agentCapabilities(): AgentCapabilities | undefined {
    return this.#initializeResponse?.capabilities;
  }

  /**
   * **UNSTABLE** (ACP RFD #1261): the `delivery` values the agent advertised
   * (`capabilities.session.prompt.delivery`); empty before `initialize()` and for agents
   * without prompt delivery (every ACP v1 agent).
   */
  get promptDelivery(): readonly PromptDelivery[] {
    const caps = this.#initializeResponse?.capabilities?.session?.prompt?.delivery;
    if (!caps) return [];
    return (["steer", "queue"] as const).filter((d) => caps[d] != null);
  }

  /**
   * Whether the agent advertised `capabilities.session.options`: it answers `session/options`
   * and takes initial `configOptions` with session setup. `false` before `initialize()`.
   */
  get supportsSessionOptions(): boolean {
    return this.#initializeResponse?.capabilities?.session?.options != null;
  }

  /**
   * **UNSTABLE** (ACP quota status): whether the agent advertised `capabilities.quota`, i.e.
   * answers `quota/status` and may send `quota/status_update`.
   */
  get supportsQuota(): boolean {
    return this.#initializeResponse?.capabilities?.quota != null;
  }

  /**
   * Whether `decide()` is available: either because an independent decision backend was configured
   * on the client (`options.decisions` / `setDecisions()`), or because the agent advertised
   * `io.github.phil65/decisions` (see `decisions.ts`). `false` before `initialize()` without one.
   */
  get supportsDecisions(): boolean {
    if (this.#decisions) return true;
    const offered = this.#initializeResponse?.capabilities?._meta?.[DECISIONS_CAPABILITY];
    return offered != null && offered !== false;
  }

  /**
   * Sets or clears the client's independent decision backend at runtime (`null` falls back to the
   * connected agent's decisions capability). Does not dispose the previous provider.
   */
  setDecisions(decisions: DecisionSource | null): void {
    this.#decisions = decisions ? toDecisionProvider(decisions) : null;
  }

  /**
   * **UNSTABLE**: the quota snapshot the client holds: the last `quotaStatus()` result or
   * `quota/status_update`, whichever arrived last; `null` before the first one.
   */
  get quota(): QuotaStatusResponse | null {
    return this.#quota;
  }

  #rejectAllPending(err: Error): void {
    for (const question of this.#openQuestions.values()) question.abort();
    for (const open of this.#openDecisions) {
      open.abort();
      open.reject(err);
    }
    this.#openDecisions.clear();
    for (const { reject } of this.#pending.values()) reject(err);
    this.#pending.clear();
    for (const rejectTurn of this.#activeTurnRejecters) rejectTurn(err);
    this.#activeTurnRejecters.clear();
  }

  /** Subscribes to live streaming `session/update` notifications from the agent. */
  onUpdate(listener: (notification: SessionUpdateNotification) => void): () => void {
    this.#updateListeners.add(listener);
    return () => {
      this.#updateListeners.delete(listener);
    };
  }

  /**
   * **UNSTABLE**: called with every new quota snapshot, in the order they arrive: each
   * `quotaStatus()` result and each `quota/status_update` (a full snapshot replacing the last).
   */
  onQuotaStatus(listener: (snapshot: QuotaStatusResponse) => void): () => void {
    this.#quotaListeners.add(listener);
    return () => {
      this.#quotaListeners.delete(listener);
    };
  }

  /** Subscribes to `elicitation/complete` notifications (when a URL elicitation finishes). */
  onElicitationComplete(listener: (notification: CompleteElicitationNotification) => void): () => void {
    this.#elicitationCompleteListeners.add(listener);
    return () => {
      this.#elicitationCompleteListeners.delete(listener);
    };
  }

  /**
   * Subscribes to every notification the agent sends (method and raw params, as received), the
   * ones the client handles itself (`session/update`, `mcp/message`, `quota/status_update`)
   * included. Meant for methods without their own hook, such as `auth/status_update` or
   * `_`-prefixed extensions.
   */
  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.#notificationListeners.add(listener);
    return () => {
      this.#notificationListeners.delete(listener);
    };
  }

  /** Holds a snapshot (a `quota/status` result or `quota/status_update`) and tells the listeners. */
  #setQuota(raw: unknown): QuotaStatusResponse | null {
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as { pools?: unknown }).pools)) return null;
    const snapshot = raw as QuotaStatusResponse;
    this.#quota = snapshot;
    for (const listener of this.#quotaListeners) callSafely(listener, snapshot);
    return snapshot;
  }

  async #handleIncoming(msg: JsonRpcMessage): Promise<void> {
    if ("method" in msg && msg.method === "session/update" && !this.#isThrowaway(msg.params)) {
      const { sessionId, update } = (msg.params ?? {}) as Partial<SessionUpdateNotification>;
      if (sessionId) this.#trackToolCall(sessionId, update);
    }

    // 1. Response to an outgoing client request
    if ("id" in msg && !("method" in msg)) {
      const resp = msg as JsonRpcResponse;
      if (resp.id === null) return;
      const entry = this.#pending.get(resp.id);
      if (!entry) return;
      this.#pending.delete(resp.id);
      if (resp.error) {
        entry.reject(new AcpError(resp.error.code, resp.error.message, resp.error.data));
      } else {
        entry.resolve(resp.result);
      }
      return;
    }

    // 2. Notification from agent (`session/update`, `mcp/message`, etc.)
    if ("method" in msg && !("id" in msg)) {
      const notifMsg = msg as JsonRpcNotification;
      if (this.#isThrowaway(notifMsg.params)) return;
      for (const listener of this.#notificationListeners) callSafely(listener, notifMsg.method, notifMsg.params);
      if (notifMsg.method === "session/update" && notifMsg.params && typeof notifMsg.params === "object") {
        const notif = notifMsg.params as SessionUpdateNotification;
        for (const listener of this.#updateListeners) callSafely(listener, notif);
        return;
      }

      if (notifMsg.method === "$/cancel_request") {
        this.#openQuestions.get((notifMsg.params as CancelRequestNotification | undefined)?.requestId ?? "")?.abort();
        return;
      }

      // Only from an agent that advertised `quota` (it must not send it otherwise).
      if (notifMsg.method === "quota/status_update" && this.supportsQuota) {
        this.#setQuota(notifMsg.params);
        return;
      }

      if (notifMsg.method === "elicitation/complete" && notifMsg.params && typeof notifMsg.params === "object") {
        const notif = notifMsg.params as CompleteElicitationNotification;
        for (const listener of this.#elicitationCompleteListeners) callSafely(listener, notif);
        return;
      }

      if (notifMsg.method === "mcp/message" && notifMsg.params && typeof notifMsg.params === "object") {
        const params = notifMsg.params as Record<string, unknown>;
        const serverId = typeof params.serverId === "string" ? params.serverId : "";
        const method = typeof params.method === "string" ? params.method : "";
        const entry = this.#mcpServersById.get(serverId);
        if (entry && method) {
          const innerParams =
            params.params && typeof params.params === "object" && !Array.isArray(params.params)
              ? (params.params as Record<string, unknown>)
              : undefined;
          await entry.handler
            .handleRequest({
              jsonrpc: "2.0",
              method,
              ...(innerParams !== undefined ? { params: innerParams } : {}),
            })
            .catch(() => {});
        }
        return;
      }
      return;
    }

    // 3. Server-to-client request (`session/request_permission`, `mcp/message`, etc.)
    if ("method" in msg && "id" in msg) {
      const req = msg as JsonRpcRequest;
      try {
        const result = await this.#handleServerRequest(req);
        await this.#transport.send({ jsonrpc: "2.0", id: req.id, result });
      } catch (err) {
        const acpErr =
          err instanceof AcpError ? err : new AcpError(-32603, err instanceof Error ? err.message : String(err));
        await this.#transport.send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: acpErr.code, message: acpErr.message, data: acpErr.data },
        });
      }
    }
  }

  /** Keeps what the agent said about a tool call until it finishes. */
  #trackToolCall(sessionId: string, update: SessionUpdate | undefined): void {
    if (update?.sessionUpdate !== "tool_call_update" && update?.sessionUpdate !== "tool_call_content_chunk") return;
    const calls = this.#openToolCalls.get(sessionId) ?? new Map<string, ToolCallUpdate>();
    const known = calls.get(update.toolCallId);
    let call: ToolCallUpdate;
    if (update.sessionUpdate === "tool_call_update") {
      const { sessionUpdate: _, ...patch } = update;
      call = patchToolCall(known, patch);
    } else {
      call = { toolCallId: update.toolCallId, ...known, content: [...(known?.content ?? []), update.content] };
    }
    if (call.status === "completed" || call.status === "failed" || call.status === "cancelled") {
      calls.delete(update.toolCallId);
    } else {
      calls.set(update.toolCallId, call);
    }
    if (calls.size > 0) this.#openToolCalls.set(sessionId, calls);
    else this.#openToolCalls.delete(sessionId);
  }

  /**
   * A permission request with its tool call complete. ACP: the request's `toolCall` is applied to
   * the stored one like a `tool_call_update` before a prompt is shown.
   */
  #withKnownToolCall(params: Record<string, unknown>): Record<string, unknown> {
    const { sessionId, subject } = params as Partial<RequestPermissionRequest>;
    if (!sessionId || subject?.type !== "tool_call" || !subject.toolCall?.toolCallId) return params;
    const { toolCall } = subject;
    const known = this.#openToolCalls.get(sessionId)?.get(toolCall.toolCallId);
    this.#trackToolCall(sessionId, { ...toolCall, sessionUpdate: "tool_call_update" });
    return { ...params, subject: { ...subject, toolCall: patchToolCall(known, toolCall) } };
  }

  /** Whether a message's params are about a throwaway session. */
  #isThrowaway(params: unknown): boolean {
    const { sessionId } = (params ?? {}) as { sessionId?: unknown };
    return typeof sessionId === "string" && this.#throwawaySessions.has(sessionId);
  }

  /** The app's answer to an agent's question, or `withdrawn` once it is over without one. */
  async #ask<T>(
    id: string | number | null,
    withdrawn: T,
    handler: (context: AgentRequestContext) => T | Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const { signal } = controller;
    if (id !== null) this.#openQuestions.set(id, controller);
    try {
      return await new Promise<T>((resolve, reject) => {
        signal.addEventListener("abort", () => resolve(withdrawn), { once: true });
        (async () => handler({ signal }))().then(resolve, reject);
      });
    } finally {
      if (id !== null) this.#openQuestions.delete(id);
    }
  }

  async #handleServerRequest(req: JsonRpcRequest): Promise<unknown> {
    let params = (req.params ?? {}) as Record<string, unknown>;
    if (req.method === "session/request_permission") params = this.#withKnownToolCall(params);

    if (req.method === "session/request_permission") {
      if (this.#isThrowaway(params)) return { outcome: { outcome: "cancelled" } };
      return await this.#ask<RequestPermissionResponse>(req.id, { outcome: { outcome: "cancelled" } }, (context) =>
        (this.#onPermissionRequest ?? rejectAllPermissions)(params as unknown as RequestPermissionRequest, context),
      );
    }

    if (req.method === "elicitation/create") {
      // Before the session exists, a question names the `session/new` request it belongs to.
      const setup = this.#pending.get(params.requestId as string | number);
      if (this.#isThrowaway(params) || setup?.throwaway) return { action: "cancel" };
      return await this.#ask<CreateElicitationResponse>(req.id, { action: "cancel" }, (context) =>
        (this.#onElicitationRequest ?? declineAllElicitations)(params as unknown as CreateElicitationRequest, context),
      );
    }

    if (req.method === "mcp/message") {
      const serverId = typeof params.serverId === "string" ? params.serverId : "";
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const method = typeof params.method === "string" ? params.method : "";
      if (!serverId || !requestId || !method) {
        throw new AcpError(-32602, "Invalid mcp/message request: serverId, requestId, and method are required");
      }
      const entry = this.#mcpServersById.get(serverId);
      if (!entry) {
        throw new AcpError(-32002, `Unknown client MCP server "${serverId}"`);
      }
      const innerParams =
        params.params && typeof params.params === "object" && !Array.isArray(params.params)
          ? (params.params as Record<string, unknown>)
          : undefined;
      const { sessionId, toolCallId } = params;
      const context: McpRequestContext = {};
      if (sessionId && typeof sessionId === "string") {
        context.sessionId = sessionId;
        if (toolCallId && typeof toolCallId === "string") context.toolCallId = toolCallId;
      }
      const resp = await entry.handler.handleRequest(
        {
          jsonrpc: "2.0",
          id: requestId,
          method,
          ...(innerParams !== undefined ? { params: innerParams } : {}),
        },
        context,
      );
      if (!resp) {
        throw new AcpError(-32603, `Client MCP server "${entry.name}" returned no response for request "${method}"`);
      }
      if (resp.error && typeof resp.error === "object") {
        const out: MessageMcpResponse = { error: resp.error };
        return out;
      }
      const out: MessageMcpResponse = {
        result: resp.result !== undefined ? resp.result : null,
      };
      return out;
    }

    throw new AcpError(-32601, `Client method not supported: ${req.method}`);
  }

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#startRequest(method, params, {
        resolve: resolve as (v: unknown) => void,
        reject,
      }).catch(reject);
    });
  }

  /**
   * Sends a request whose outcome goes to `entry`, called synchronously while the response is
   * dispatched (so it runs before any later message). Returns the request id.
   */
  async #startRequest(method: string, params: unknown, entry: PendingRequest, signal?: AbortSignal): Promise<number> {
    if (this.#disposed) {
      throw new AcpError(-32000, "AcpClient has been disposed");
    }
    // Before `#closed`: a connection that failed to open says why.
    if (this.#transport.ready) {
      await this.#transport.ready;
    }
    if (this.#disposed) {
      throw new AcpError(-32000, "AcpClient has been disposed");
    }
    if (this.#closed) {
      throw new AcpError(-32000, "ACP transport closed");
    }
    // Aborted while the transport was getting ready: never send it.
    if (signal?.aborted) {
      throw new AcpError(REQUEST_CANCELLED, "Request withdrawn before it was sent");
    }
    const id = this.#nextId++;
    const msg: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.#pending.set(id, entry);
    const failed = (err: unknown) => {
      if (this.#pending.delete(id)) entry.reject(err instanceof Error ? err : new Error(String(err)));
    };
    try {
      Promise.resolve(this.#transport.send(msg)).catch(failed);
    } catch (err) {
      failed(err); // a transport that throws synchronously (e.g. already closed)
      throw err;
    }
    return id;
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (this.#disposed || this.#closed) return;
    if (this.#transport.ready) {
      await this.#transport.ready;
    }
    if (this.#disposed || this.#closed) return;
    await this.#transport.send({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  #buildMcpServers(explicit?: McpServer[]): McpServer[] {
    const merged: McpServer[] = [...(explicit ?? [])];
    const supportsMcpAcp = Boolean(this.#initializeResponse?.capabilities?.session?.mcp?.acp);
    if (supportsMcpAcp && this.#mcpServerDefs.length > 0) {
      const seenNames = new Set(merged.map((s) => s.name));
      for (const def of this.#mcpServerDefs) {
        if (!seenNames.has(def.name)) {
          merged.push(def);
          seenNames.add(def.name);
        }
      }
    }
    return merged;
  }

  #buildSystemPrompt(input: string | SystemPrompt | null | undefined): SystemPrompt | undefined {
    const caps = this.#initializeResponse?.capabilities?.session?.systemPrompt;
    if (!caps) return undefined;
    const prompt = normalizeSystemPrompt(input);
    // `append` is always supported; other modes only when advertised (agents must refuse unknown modes).
    if (
      prompt &&
      prompt.mode !== "append" &&
      !(caps.mode as Record<string, unknown> | null | undefined)?.[prompt.mode]
    ) {
      throw new AcpError(-32602, `The agent does not support system prompt mode "${prompt.mode}"`);
    }
    return prompt;
  }

  /**
   * Splits initial config option values by how they reach the agent: with the setup request
   * (`send`) when it advertises `capabilities.session.options`, else one by one afterwards
   * (`after`). Two entries for one option are an error either way, as the agent would answer.
   */
  #initialConfigOptions(entries: InitialSessionConfigOption[] | undefined): {
    send?: InitialSessionConfigOption[];
    after: InitialSessionConfigOption[];
  } {
    if (entries === undefined) return { after: [] };
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.configId)) {
        throw new AcpError(-32602, `Two initial values for config option "${entry.configId}"`);
      }
      seen.add(entry.configId);
    }
    if (!this.supportsSessionOptions) return { after: entries };
    // A v1 agent can have the capability and still offer its models / modes the old way: those
    // made-up options are not the agent's, so they are set after the session exists.
    return {
      send: entries.filter((entry) => !isV1ModelOrModeConfigId(entry.configId)),
      after: entries.filter((entry) => isV1ModelOrModeConfigId(entry.configId)),
    };
  }

  /**
   * For an agent without `capabilities.session.options`: sets the initial values with
   * `session/set_config_option`, in order, and returns `response` with the options the session
   * has after that. A value the agent refuses is skipped, as it would be in a setup request.
   */
  async #applyConfigOptions<T extends { configOptions?: SessionConfigOption[] }>(
    sessionId: string,
    response: T,
    entries: InitialSessionConfigOption[],
  ): Promise<T> {
    let configOptions = response.configOptions;
    for (const entry of entries) {
      try {
        const res = await this.request<SetSessionConfigOptionResponse>("session/set_config_option", {
          sessionId,
          ...entry,
        });
        if (Array.isArray(res?.configOptions)) configOptions = res.configOptions;
      } catch (err) {
        // Invalid params: an option or value the agent does not have. Method not found: no options.
        if (!(err instanceof AcpError) || (err.code !== -32602 && err.code !== -32601)) throw err;
      }
    }
    return configOptions === response.configOptions ? response : { ...response, configOptions };
  }

  /** Performs the ACP v2 `initialize` handshake and caches the agent's response/capabilities. */
  async initialize(): Promise<InitializeResponse> {
    const request = this.request<InitializeResponse>("initialize", {
      protocolVersion: this.#protocolVersion,
      info: this.#clientInfo,
      capabilities: this.#clientCapabilities,
    });
    this.#initializing = request;
    try {
      const res = await request;
      this.#initializeResponse = res;
      return res;
    } finally {
      if (this.#initializing === request) this.#initializing = undefined;
    }
  }

  /** Creates a new ACP session. */
  async newSession(options: NewSessionOptions = {}): Promise<NewSessionResponse> {
    const cwd = options.cwd ?? "/";
    if (!isAbsolutePath(cwd)) {
      return Promise.reject(new AcpError(-32602, `Session cwd must be an absolute path: "${cwd}"`));
    }
    const mcpServers = this.#buildMcpServers(options.mcpServers);
    const systemPrompt = this.#buildSystemPrompt(options.systemPrompt);
    const initial = this.#initialConfigOptions(options.configOptions);
    const res = await this.request<NewSessionResponse>("session/new", {
      cwd,
      mcpServers,
      ...(options.additionalDirectories !== undefined ? { additionalDirectories: options.additionalDirectories } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(initial.send !== undefined ? { configOptions: initial.send } : {}),
      ...(options._meta !== undefined ? { _meta: options._meta } : {}),
    });
    this.#throwawaySessions.delete(res.sessionId); // an agent may use an id again
    return this.#applyConfigOptions(res.sessionId, res, initial.after);
  }

  /** Resumes an existing ACP session (`session/resume`). */
  async resumeSession(options: ResumeSessionOptions): Promise<ResumeSessionResponse> {
    const cwd = options.cwd ?? "/";
    if (!isAbsolutePath(cwd)) {
      return Promise.reject(new AcpError(-32602, `Session cwd must be an absolute path: "${cwd}"`));
    }
    const mcpServers = this.#buildMcpServers(options.mcpServers);
    const systemPrompt = this.#buildSystemPrompt(options.systemPrompt);
    const initial = this.#initialConfigOptions(options.configOptions);
    this.#throwawaySessions.delete(options.sessionId); // someone wants it after all
    const res = await this.request<ResumeSessionResponse>("session/resume", {
      sessionId: options.sessionId,
      cwd,
      mcpServers,
      ...(options.additionalDirectories !== undefined ? { additionalDirectories: options.additionalDirectories } : {}),
      ...(options.replayFrom !== undefined ? { replayFrom: options.replayFrom } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(initial.send !== undefined ? { configOptions: initial.send } : {}),
      ...(options._meta !== undefined ? { _meta: options._meta } : {}),
    });
    return this.#applyConfigOptions(options.sessionId, res, initial.after);
  }

  /**
   * Asks which config options (and commands) a session would start with, without creating or
   * resuming one (`session/options`): for a model or mode picker shown before the first prompt.
   * With `sessionId`: what resuming that session would return. The result is a snapshot; the
   * options a session really has are in its setup response. Rejects locally with `AcpError`
   * `-32601` when the agent did not advertise `capabilities.session.options` (nothing is sent).
   */
  sessionOptions(query: SessionOptionsQuery = {}): Promise<SessionOptionsResponse> {
    if (!this.supportsSessionOptions) {
      return Promise.reject(new AcpError(-32601, "The agent does not advertise session options"));
    }
    const cwd = query.cwd ?? "/";
    if (!isAbsolutePath(cwd)) {
      return Promise.reject(new AcpError(-32602, `Session cwd must be an absolute path: "${cwd}"`));
    }
    return this.request<SessionOptionsResponse>("session/options", {
      cwd,
      ...(query.additionalDirectories !== undefined ? { additionalDirectories: query.additionalDirectories } : {}),
      ...(query.sessionId !== undefined ? { sessionId: query.sessionId } : {}),
      ...(query._meta !== undefined ? { _meta: query._meta } : {}),
    });
  }

  /**
   * Asks which config options a new session would have, also when the agent does not advertise
   * `session/options`: for a model picker shown before any chat exists. Initializes the client if
   * that has not happened yet, so `new AcpClient(transport)` is all it needs; a client in use is
   * fine too.
   *
   * Where `session/options` is missing or fails, a throwaway session answers: created without any
   * MCP server (the client's own included), never prompted, and deleted (or closed, if the agent
   * has no `session/delete`) before the promise settles. The client's listeners and handlers don't
   * see that session; its permission requests and questions are cancelled.
   *
   * Rejects with the agent's own `AcpError` when it lets nobody in (`-32000`, "Authentication
   * required"; no throwaway session is tried then), with a `TimeoutError` `DOMException` after
   * `timeoutMs`, and with the signal's reason. Once the default options are known, a timeout only
   * leaves the remaining models out of `byModel`. Cleaning up may add up to 4 seconds.
   */
  async probeSessionOptions(options: ProbeSessionOptions = {}): Promise<SessionOptionsProbe> {
    const { cwd = "/", additionalDirectories, _meta, perModel, timeoutMs = PROBE_TIMEOUT_MS, signal } = options;
    if (!isAbsolutePath(cwd)) {
      throw new AcpError(-32602, `Session cwd must be an absolute path: "${cwd}"`);
    }
    signal?.throwIfAborted();
    const query = {
      cwd,
      ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
      ...(_meta !== undefined ? { _meta } : {}),
    };

    let over = false;
    let giveUp!: (reason: unknown) => void;
    const givenUp = new Promise<never>((_, reject) => {
      giveUp = (reason) => {
        over = true;
        reject(reason);
      };
    });
    givenUp.catch(() => {}); // it may come when nothing waits any more
    const inTime = <T>(promise: Promise<T>): Promise<T> => Promise.race([givenUp, promise]);
    const timer = setTimeout(
      () => giveUp(new DOMException("The agent did not say in time which options it has", "TimeoutError")),
      Math.min(timeoutMs, 2 ** 31 - 1),
    );
    const onAbort = () => giveUp(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (!this.#initializeResponse) await inTime(this.#initializing ?? this.initialize());

      if (this.supportsSessionOptions) {
        try {
          const configOptions = (await inTime(this.sessionOptions(query)))?.configOptions ?? [];
          const model = perModel ? findModelOption(configOptions) : null;
          return {
            configOptions,
            source: "session/options",
            ...(perModel ? { byModel: model ? { [model.currentValue]: configOptions } : {} } : {}),
          };
        } catch (err) {
          // -32000: not logged in, or the connection is gone. A session would fail the same way.
          if (over || !(err instanceof AcpError) || err.code === -32000) throw err;
        }
      }

      const session = await inTime(this.#newThrowawaySession(query, () => over));
      const { sessionId } = session;
      const configOptions = session.configOptions ?? [];
      const model = perModel ? findModelOption(configOptions) : null;
      const byModel = new Map<string, SessionConfigOption[]>();
      let switched = false;
      try {
        if (model) {
          byModel.set(model.currentValue, configOptions);
          const others = new Set(model.choices.map((choice) => choice.value));
          others.delete(model.currentValue);
          const most = perModel === true ? PROBE_MAX_MODELS : Math.max(0, Number(perModel));
          for (const value of [...others].slice(0, most)) {
            if (over) break;
            switched = true;
            try {
              const res = await inTime(this.setConfigOption(sessionId, model.configId, value));
              // Only what the agent says it switched to counts.
              if (findModelOption(res?.configOptions)?.currentValue === value) byModel.set(value, res.configOptions);
            } catch (err) {
              if (over) break;
              if (this.#closed || !(err instanceof AcpError)) throw err; // the connection is gone
              // else: a model it refuses, go on with the next
            }
          }
        }
        signal?.throwIfAborted();
      } finally {
        // Agents may keep the last choice as the default for new sessions: put the first one back.
        await this.#endThrowawaySession(sessionId, switched && model ? model : undefined);
      }
      return {
        configOptions,
        source: "session/new",
        ...(perModel ? { byModel: Object.fromEntries(byModel) } : {}),
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** `session/new` for a probe; an answer that comes after the probe gave up is cleaned up here. */
  #newThrowawaySession(query: SessionOptionsQuery, abandoned: () => boolean): Promise<NewSessionResponse> {
    return new Promise<NewSessionResponse>((resolve, reject) => {
      this.#startRequest(
        "session/new",
        { ...query, mcpServers: [] },
        {
          throwaway: true,
          // Runs while the response is dispatched, so the session's first update is caught already.
          resolve: (result) => {
            const session = (result ?? {}) as NewSessionResponse;
            this.#throwawaySessions.add(session.sessionId);
            if (abandoned()) void this.#endThrowawaySession(session.sessionId);
            resolve(session);
          },
          reject,
        },
      ).catch(reject);
    });
  }

  /** Puts a config option back if asked to, then deletes or closes the session. Never rejects. */
  async #endThrowawaySession(sessionId: string, restore?: { configId: string; currentValue: string }): Promise<void> {
    if (this.#closed) return;
    if (restore) {
      await settledWithin(this.setConfigOption(sessionId, restore.configId, restore.currentValue), PROBE_CLEANUP_MS);
    }
    // Deleting closes the session too, and leaves no empty chat in the agent's history.
    const ended =
      this.agentCapabilities?.session?.delete != null
        ? this.request("session/delete", { sessionId }).catch(() => this.closeSession(sessionId))
        : this.closeSession(sessionId);
    await settledWithin(ended, PROBE_CLEANUP_MS);
  }

  /**
   * **UNSTABLE** (ACP quota status): asks the agent for its quota snapshot (`quota/status`; no
   * session needed). The result becomes `client.quota` and goes to `onQuotaStatus` listeners in
   * the order it arrived relative to `quota/status_update`s. Rejects locally with `AcpError`
   * `-32601` when the agent did not advertise `capabilities.quota` (nothing is sent). A failure
   * means the quota is unknown, nothing else.
   */
  quotaStatus(): Promise<QuotaStatusResponse> {
    if (!this.supportsQuota) {
      return Promise.reject(new AcpError(-32601, "The agent does not advertise quota status"));
    }
    return new Promise<QuotaStatusResponse>((resolve, reject) => {
      this.#startRequest(
        "quota/status",
        {},
        {
          // Applied while the response is dispatched, so a later `quota/status_update` replaces it.
          resolve: (result) => {
            const snapshot = this.#setQuota(result);
            if (snapshot) resolve(snapshot);
            else reject(new AcpError(-32603, "Invalid quota/status result: pools must be an array"));
          },
          reject,
        },
      ).catch(reject);
    });
  }

  /**
   * Asks a decision model typed questions about a state (an extension of ACP, see `decisions.ts`; no
   * session needed, and nothing of it is in a conversation). The answers have the names and types of
   * the questions; each can also be a `refusal`. Rejects locally with `AcpError` `-32601` when the
   * agent does not offer it (`supportsDecisions`), and with `-32800` as soon as `signal` aborts.
   */
  decide<const Q extends DecisionQuestions>(
    request: DecisionRequest<Q>,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<DecisionResponse<Q>> {
    if (this.#decisions) {
      return this.#decideWithProvider(this.#decisions, request, signal);
    }
    if (!this.supportsDecisions) {
      return Promise.reject(new AcpError(-32601, "The agent does not offer decision models"));
    }
    const withdrawn = () => new AcpError(REQUEST_CANCELLED, "Request withdrawn");
    if (signal?.aborted) return Promise.reject(withdrawn());
    return new Promise<DecisionResponse<Q>>((resolve, reject) => {
      let requestId: number | undefined;
      let settled = false;
      const withdraw = () => {
        reject(withdrawn());
        // Not answered yet, and by some agents never
        if (requestId === undefined || !this.#pending.delete(requestId)) return;
        void this.notify("$/cancel_request", { requestId }).catch(() => {});
      };
      signal?.addEventListener("abort", withdraw, { once: true });
      const done = () => {
        settled = true;
        signal?.removeEventListener("abort", withdraw);
      };
      const fail = (err: Error) => {
        done();
        reject(err);
      };
      const answered = (result: unknown) => {
        done();
        const answers = (result as { answers?: unknown } | null)?.answers;
        if (typeof answers === "object" && answers !== null) resolve(result as DecisionResponse<Q>);
        else reject(new AcpError(-32603, "Invalid result: a decision needs answers"));
      };
      this.#startRequest(DECISIONS_METHOD, request, { resolve: answered, reject: fail }, signal).then((id) => {
        requestId = id;
        // Aborted between sending and learning the id
        if (signal?.aborted && !settled) withdraw();
      }, fail);
    });
  }

  #runWithDecisionProvider<T>(run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.#disposed) return Promise.reject(new AcpError(-32000, "AcpClient disposed"));
    const withdrawn = () => new AcpError(REQUEST_CANCELLED, "Request withdrawn");
    if (signal?.aborted) return Promise.reject(withdrawn());
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      let settled = false;
      const cleanup = () => {
        settled = true;
        this.#openDecisions.delete(entry);
        signal?.removeEventListener("abort", onAbort);
      };
      const settleReject = (err: Error) => {
        if (settled) return;
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        controller.abort();
        settleReject(withdrawn());
      };
      const entry = {
        abort: () => controller.abort(),
        reject: settleReject,
      };
      this.#openDecisions.add(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
      run(controller.signal).then(
        (result) => {
          if (settled) return;
          cleanup();
          resolve(result);
        },
        (err: unknown) => {
          if (err instanceof AcpError) return settleReject(err);
          const { code, data } = (err ?? {}) as { code?: unknown; data?: unknown };
          const message = err instanceof Error ? err.message : String(err);
          settleReject(new AcpError(typeof code === "number" ? code : -32603, message, data));
        },
      );
    });
  }

  #decideWithProvider<const Q extends DecisionQuestions>(
    provider: DecisionProvider,
    request: DecisionRequest<Q>,
    signal?: AbortSignal,
  ): Promise<DecisionResponse<Q>> {
    return this.#runWithDecisionProvider(
      async (combinedSignal) =>
        (await answerDecisionsMethod(provider, DECISIONS_METHOD, request, combinedSignal)) as DecisionResponse<Q>,
      signal,
    );
  }

  /**
   * The models that `decide()` can ask, with the kinds of questions each answers. Rejects with `AcpError`
   * `-32601` when neither the configured decision backend nor the agent lists them.
   */
  async decisionModels(): Promise<DecisionModelInfo[]> {
    if (this.#decisions) {
      const provider = this.#decisions;
      return await this.#runWithDecisionProvider(async (signal) => {
        const result = (await answerDecisionsMethod(provider, DECISION_MODELS_METHOD, {}, signal)) as {
          models: DecisionModelInfo[];
        };
        if (!Array.isArray(result?.models)) throw new AcpError(-32603, "Invalid result: models must be an array");
        return result.models;
      });
    }
    const offered = this.#initializeResponse?.capabilities?._meta?.[DECISIONS_CAPABILITY];
    if (!(offered as { models?: unknown } | null | undefined)?.models) {
      throw new AcpError(-32601, "The agent does not list decision models");
    }
    const result = await this.request<{ models?: DecisionModelInfo[] } | null>(DECISION_MODELS_METHOD, {});
    if (!Array.isArray(result?.models)) throw new AcpError(-32603, "Invalid result: models must be an array");
    return result.models;
  }

  /** Lists sessions known to the agent. */
  listSessions(params?: string | ListSessionsRequest): Promise<ListSessionsResponse> {
    if (typeof params === "string") {
      return this.request<ListSessionsResponse>("session/list", { cwd: params });
    }
    return this.request<ListSessionsResponse>("session/list", params ?? {});
  }

  /** Updates a session config option using ACP v2's `{ type: "id" | "boolean", value }` shape. */
  setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<SetSessionConfigOptionResponse> {
    return this.request<SetSessionConfigOptionResponse>("session/set_config_option", {
      sessionId,
      configId,
      ...(typeof value === "boolean" ? { type: "boolean" as const, value } : { type: "id" as const, value }),
    });
  }

  /** Closes a session and frees its state on the agent. */
  closeSession(sessionId: string): Promise<CloseSessionResponse> {
    return this.request<CloseSessionResponse>("session/close", { sessionId });
  }

  /** Sends a `session/cancel` notification to abort an active foreground turn. */
  cancel(sessionId: string): Promise<void> {
    return this.notify("session/cancel", { sessionId });
  }

  /**
   * Sends a user message to `sessionId` and resolves with the summary of its turn once the agent
   * reports `state_update: { state: "idle" }`: aggregated assistant text, thoughts, tool calls,
   * images, usage, stop reason, and the user `messageId`.
   *
   * The summary covers the updates from the message's insertion on (ACP v2: the `session/prompt`
   * response, or the agent's `user_message` with the same id when it comes first) until the next
   * `idle`. Without `delivery` that is the turn the message starts. With `delivery: "steer"` it is
   * the rest of the running turn; with `delivery: "queue"` it is the message's own turn after the
   * running one. `onInserted` reports the insertion, which may come long before `idle`.
   *
   * Rejects with `AcpError`: `-32602` for a `delivery` value the agent did not advertise (nothing
   * is sent), `-32800` when `signal` withdrew the prompt before insertion, the agent's error when
   * `session/prompt` fails, the turn's error when it ends with `stopReason: "error"`, and `-32000`
   * when the transport closes first (a pending prompt is dropped with its connection).
   */
  async prompt(
    sessionId: string,
    content: string | ContentBlock[],
    options: PromptOptions = {},
  ): Promise<PromptTurnSummary> {
    const blocks: ContentBlock[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const { delivery, signal } = options;
    if (delivery != null && !this.promptDelivery.includes(delivery)) {
      throw new AcpError(-32602, `The agent does not support prompt delivery "${delivery}"`);
    }
    if (signal?.aborted) {
      throw new AcpError(REQUEST_CANCELLED, "Prompt withdrawn before it was sent");
    }

    const messages = new MessageParts();
    const thoughts = new MessageParts();
    const toolMap = new Map<string, CollectedToolCall>();
    // The turn's model calls, when the agent reports them as `token_usage` updates.
    let turnUsage: Usage | null = null;

    const collect = (u: SessionUpdate) => {
      callSafely(options.onUpdate, u);
      switch (u.sessionUpdate) {
        case "token_usage":
          turnUsage = addUsage(turnUsage, u.usage);
          break;
        case "agent_message_chunk":
          messages.append(u.messageId, u.content);
          break;
        case "agent_message":
          if (u.content !== undefined) messages.replace(u.messageId, u.content);
          break;
        case "agent_thought_chunk":
          thoughts.append(u.messageId, u.content);
          break;
        case "agent_thought":
          if (u.content !== undefined) thoughts.replace(u.messageId, u.content);
          break;
        case "tool_call_update": {
          const existing = toolMap.get(u.toolCallId) ?? {
            toolCallId: u.toolCallId,
            name: u.name,
            title: u.title ?? u.name ?? u.toolCallId,
            kind: u.kind,
            status: u.status ?? "pending",
            content: [],
          };
          if (u.name !== undefined) existing.name = u.name;
          if (u.title !== undefined) {
            existing.title = u.title ?? existing.name ?? u.toolCallId;
          }
          if (u.kind !== undefined) existing.kind = u.kind;
          if (u.status !== undefined) existing.status = u.status ?? "pending";
          if (u.rawInput !== undefined) existing.rawInput = u.rawInput;
          if (u.rawOutput !== undefined) existing.rawOutput = u.rawOutput;
          if (u.content !== undefined) {
            const replaced: ContentBlock[] = [];
            const diffs: ToolCallDiff[] = [];
            if (Array.isArray(u.content)) {
              for (const item of u.content) {
                if (item.type === "content") replaced.push(item.content);
                else if (item.type === "diff") diffs.push(item);
              }
            }
            existing.content = replaced;
            if (diffs.length > 0) existing.diffs = diffs;
            else delete existing.diffs;
          }
          toolMap.set(u.toolCallId, existing);
          break;
        }
        case "tool_call_content_chunk": {
          const existing = toolMap.get(u.toolCallId) ?? {
            toolCallId: u.toolCallId,
            title: u.toolCallId,
            status: "in_progress",
            content: [],
          };
          if (u.content.type === "content") {
            existing.content.push(u.content.content);
          } else if (u.content.type === "diff") {
            existing.diffs = [...(existing.diffs ?? []), u.content];
          }
          toolMap.set(u.toolCallId, existing);
          break;
        }
        case "state_update":
          if (u.state === "idle") settle({ idle: u });
          break;
      }
    };

    // Updates seen before insertion: the `user_message` of this prompt may arrive before its
    // response, and the updates after it belong to this prompt's turn. Bounded to the current
    // turn: once a turn reported `idle`, the next `user_message` starts the buffer afresh (a
    // waiting prompt never holds the updates of earlier turns).
    let buffered: SessionUpdate[] | null = [];
    let bufferHasIdle = false;
    let messageId = "";
    let settled = false;
    let resolveOutcome!: (outcome: { idle: IdleStateUpdate } | { error: Error }) => void;
    const outcome = new Promise<{ idle: IdleStateUpdate } | { error: Error }>((resolve) => {
      resolveOutcome = resolve;
    });
    const settle = (result: { idle: IdleStateUpdate } | { error: Error }) => {
      if (settled) return;
      settled = true;
      resolveOutcome(result);
    };
    const rejectTurn = (err: Error) => settle({ error: err });

    const onInserted = (result: unknown) => {
      if (settled || buffered === null) return;
      messageId = (result as PromptResponse | null)?.messageId ?? "";
      const pending = buffered;
      buffered = null;
      callSafely(options.onInserted, messageId);
      const start = messageId
        ? pending.findIndex((u) => u.sessionUpdate === "user_message" && u.messageId === messageId)
        : -1;
      if (start >= 0) {
        for (const u of pending.slice(start)) {
          if (settled) break;
          collect(u);
        }
      }
    };

    this.#activeTurnRejecters.add(rejectTurn);
    const unsub = this.onUpdate((notif) => {
      if (notif.sessionId !== sessionId || settled) return;
      const u = notif.update;
      if (!buffered) {
        collect(u);
      } else if (u.sessionUpdate === "user_message") {
        if (bufferHasIdle) {
          buffered = [];
          bufferHasIdle = false;
        }
        buffered.push(u);
      } else if (buffered.length > 0) {
        // Only a `user_message` can start this prompt's part of the session.
        buffered.push(u);
        if (u.sessionUpdate === "state_update" && u.state === "idle") bufferHasIdle = true;
      }
    });

    let requestId: number | undefined;
    const withdraw = () => {
      if (requestId === undefined || buffered === null || settled) return;
      void this.notify("$/cancel_request", { requestId }).catch(() => {});
    };
    signal?.addEventListener("abort", withdraw, { once: true });

    try {
      requestId = await this.#startRequest(
        "session/prompt",
        {
          sessionId,
          prompt: blocks,
          ...(delivery != null ? { delivery } : {}),
          ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
          ...(options._meta !== undefined ? { _meta: options._meta } : {}),
        },
        { resolve: onInserted, reject: rejectTurn },
        signal,
      );
      // Aborted between sending and learning the id: withdraw now.
      if (signal?.aborted) withdraw();

      const result = await outcome;
      if ("error" in result) throw result.error;
      const idle = result.idle;
      const stopReason: StopReason = idle.stopReason ?? "end_turn";

      if (stopReason === "error") {
        throw new AcpError(idle.error?.code ?? -32603, idle.error?.message ?? "Prompt turn failed", idle.error?.data);
      }

      const toolCalls = Array.from(toolMap.values());
      const images: { data: string; mimeType: string }[] = [...messages.images];
      for (const tc of toolCalls) {
        for (const block of tc.content) {
          if (block.type === "image") {
            images.push({ data: block.data, mimeType: block.mimeType });
          }
        }
      }

      return {
        messageId,
        stopReason,
        text: messages.text,
        thoughts: thoughts.text,
        toolCalls,
        images,
        // `token_usage` updates win over the idle state's `usage` (the same tokens).
        ...((turnUsage ?? idle.usage) ? { usage: (turnUsage ?? idle.usage) as Usage } : {}),
      };
    } finally {
      settled = true;
      unsub();
      signal?.removeEventListener("abort", withdraw);
      this.#activeTurnRejecters.delete(rejectTurn);
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#closed = true;
    this.#unsubMessage();
    this.#unsubClose?.();
    this.#updateListeners.clear();
    this.#closeListeners.clear();
    this.#notificationListeners.clear();
    this.#quotaListeners.clear();
    this.#rejectAllPending(new AcpError(-32000, "AcpClient disposed"));
    this.#transport.close();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}
