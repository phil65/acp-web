import {
  PROTOCOL_VERSION,
  QUOTA_EXCEEDED,
  REQUEST_CANCELLED,
  addUsage,
  type AcpToolDefinition,
  type AcpTransport,
  type CloseSessionResponse,
  type ContentBlock,
  type CumulativeUsage,
  type FetchLike,
  type InitializeResponse,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type McpHandlerLike,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type QuotaExceededErrorData,
  type QuotaStatusResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionOptionsRequest,
  type SessionOptionsResponse,
  type SessionConfigOption,
  type SessionConfigSelectGroup,
  type SessionConfigSelectOption,
  type SessionUpdate,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type StopReason,
  type SystemPrompt,
  type Usage,
} from "./protocol.js";
import { apiError, statusError } from "./api-error.js";
import { describeModel, fetchModelList, isChatModel, isOpenAiUrl, type ModelInfo, type ModelSource } from "./models.js";
import { fetchOpenRouterQuota, isOpenRouterUrl, type QuotaSource } from "./quota.js";
import {
  DECISIONS_CAPABILITY,
  DECISIONS_METHOD,
  DECISION_MODELS_METHOD,
  answerDecisionsMethod,
  isDecisionProvider,
  type DecisionSource,
} from "./decisions.js";
import { createMemoryTransportPair } from "./transports.js";
import { VERSION } from "./version.js";

/**
 * Converts any standard MCP JSON-RPC handler (such as `formcad/mcp`'s `createMcpHandler()`)
 * into `AcpToolDefinition[]` executable directly inside `ByokAcpAgent`.
 */
export async function toolsFromMcpHandler(
  handler: McpHandlerLike,
  options: { prefix?: string } = {},
): Promise<AcpToolDefinition[]> {
  const listResp = await handler.handleRequest({
    jsonrpc: "2.0",
    id: "acp-web-tools-list",
    method: "tools/list",
    params: {},
  });
  if (!listResp || listResp.error) {
    throw new Error(`Failed to list tools from MCP handler: ${listResp?.error?.message ?? "empty response"}`);
  }
  const toolsList = (listResp.result as { tools?: unknown[] } | undefined)?.tools;
  if (!Array.isArray(toolsList)) return [];

  const prefix = options.prefix ?? "";
  let callCounter = 1;

  return toolsList
    .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
    .map((t) => {
      const rawName = String(t.name ?? "");
      const exposedName = prefix ? `${prefix}${rawName}` : rawName;
      return {
        name: exposedName,
        description: typeof t.description === "string" ? t.description : undefined,
        inputSchema:
          t.inputSchema && typeof t.inputSchema === "object"
            ? (t.inputSchema as Record<string, unknown>)
            : { type: "object", properties: {} },
        async execute(args, { sessionId, toolCallId }) {
          const callResp = await handler.handleRequest(
            {
              jsonrpc: "2.0",
              id: `acp-web-call-${callCounter++}`,
              method: "tools/call",
              params: { name: rawName, arguments: args },
            },
            { sessionId, toolCallId },
          );
          if (!callResp) {
            return { content: [{ type: "text", text: "Empty response from MCP handler" }], isError: true };
          }
          if (callResp.error) {
            return {
              content: [{ type: "text", text: `MCP error ${callResp.error.code}: ${callResp.error.message}` }],
              isError: true,
            };
          }
          const result = (callResp.result ?? {}) as {
            content?: unknown[];
            isError?: boolean;
          };
          const blocks: ContentBlock[] = [];
          if (Array.isArray(result.content)) {
            for (const item of result.content) {
              if (!item || typeof item !== "object") continue;
              const rec = item as Record<string, unknown>;
              if (rec.type === "text" && typeof rec.text === "string") {
                blocks.push({ type: "text", text: rec.text });
              } else if (rec.type === "image" && typeof rec.data === "string" && typeof rec.mimeType === "string") {
                blocks.push({ type: "image", data: rec.data, mimeType: rec.mimeType });
              }
            }
          }
          if (blocks.length === 0) {
            blocks.push({ type: "text", text: JSON.stringify(result) });
          }
          return { content: blocks, isError: Boolean(result.isError) };
        },
      };
    });
}

// -----------------------------------------------------------------------------
// OpenAI-compatible wire types (internal to the BYOK shim)
// -----------------------------------------------------------------------------

export type ChatMessageContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  /** A PDF, as a data URL. */
  | { type: "file"; file: { filename: string; file_data: string } };

export interface OpenAiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** What Gemini sent with the call and wants back with it. */
  gemini?: { id?: string; thoughtSignature?: string };
}

export interface OpenAiChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ChatMessageContentPart[] | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
}

export interface ByokSessionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** A model offered in the session's Model option (`id` is sent as `model`). */
export type ByokModelOption = ModelInfo;

/** Above this many models the Model option groups them by the vendor prefix of their id (`anthropic/…`). */
const GROUP_MODELS_ABOVE = 20;
const DEFAULT_MODEL_LIST_TTL_MS = 24 * 60 * 60 * 1000;
/** A model's `ModelBenchmarks` in the `_meta` of its choice in the Model option. */
const BENCHMARKS_META_KEY = "acp-web/benchmarks";

export type ByokProvider = "openai" | "anthropic" | "gemini";

export interface ByokAcpAgentOptions {
  /** API key. Can also be updated via `setApiKey()`. */
  apiKey: string;
  /** Default model ID (e.g. `"~anthropic/claude-sonnet-latest"`, `"claude-sonnet-5-6"`, `"gemini-flash-latest"`, `"gpt-6-luna"`). */
  model: string;
  /**
   * Wire protocol adapter (`"openai"` for OpenRouter/OpenAI/Groq/Ollama, `"anthropic"` for direct Anthropic CORS API,
   * `"gemini"` for direct Google Gemini CORS API). Auto-detected from `baseUrl` when omitted (defaults to `"openai"`).
   */
  provider?: ByokProvider;
  /**
   * API base URL. Defaults by provider:
   * - `"openai"`: `"https://openrouter.ai/api/v1"`
   * - `"anthropic"`: `"https://api.anthropic.com/v1"`
   * - `"gemini"`: `"https://generativelanguage.googleapis.com/v1beta"`
   */
  baseUrl?: string;
  /** Optional extra HTTP headers (e.g. OpenRouter `HTTP-Referer`, `X-OpenRouter-Title`). */
  headers?: Record<string, string>;
  /** Default system prompt applied to new sessions unless overridden in `session/new`. */
  systemPrompt?: string;
  /** Inline browser/JS tools exposed to the model. */
  tools?: AcpToolDefinition[];
  /** MCP handlers (e.g. `formcad/mcp` `createMcpHandler()`) whose tools are auto-discovered and wired into the agent. */
  mcpHandlers?: McpHandlerLike[];
  /**
   * Models offered in the session's Model option (ACP `configOptions`, `configId: "model"`): shown
   * until the provider's own list arrives (`discoverModels`), and kept when it can't be loaded.
   */
  availableModels?: ByokModelOption[];
  /**
   * Where the Model option's choices come from. `true`: the provider's list,
   * `${baseUrl}/models` (see `fetchModelList`), loaded in the background when the first session
   * starts; open sessions get a `config_option_update` when it arrives, and `availableModels`
   * stays when it can't be loaded. `false`: `availableModels` only. A function: your own source,
   * for an API whose list has another shape. Default: `true` without `availableModels`, `false`
   * with them (a curated list stays curated; pass `true` to treat it as the fallback).
   */
  discoverModels?: boolean | ModelSource;
  /**
   * What takes the place of `model` when the provider's list arrives without it (a model that was
   * retired): the first of these that the list has. Without them, or with none in the list, `model` stays.
   */
  fallbackModels?: string[];
  /** Which of the provider's models to offer. Default: `isChatModel` (models that output text). */
  modelFilter?: (model: ModelInfo) => boolean;
  /** How long a loaded model list is reused, in `storage` when given. Default 24 hours. */
  modelListTtlMs?: number;
  /**
   * Also tell a model's two main benchmark indexes in its description in the Model option, for
   * clients that only show text. Default `false`: they are in the choice's `_meta` only
   * (`"acp-web/benchmarks"`, a `ModelBenchmarks`), with all others.
   */
  describeBenchmarks?: boolean;
  /** Maximum tool-calling loop iterations per prompt turn. Defaults to `12`. */
  maxSteps?: number;
  /** Optional sampling temperature. */
  temperature?: number;
  /** Optional max output tokens per LLM call. Default: the API's, for Anthropic (which demands one) 16000. */
  maxTokens?: number;
  /** When `true` (default), tool-returned `image` blocks are forwarded to the model as vision `image_url` attachments. */
  sendImagesToModel?: boolean;
  /** Optional persistence backend (e.g. `window.localStorage`) to persist conversation sessions across reloads. */
  storage?: ByokSessionStorage;
  /** Storage key prefix when `storage` is provided. Defaults to `"acp-web:byok"`. */
  storageKey?: string;
  /**
   * **UNSTABLE** (ACP quota status): where `quota/status` gets the provider's quota. `true`:
   * OpenRouter's `GET /key` and `GET /credits` at `baseUrl` (see `fetchOpenRouterQuota`).
   * `false`: no quota (`capabilities.quota` is not advertised). A function: your own source.
   * Default: `true` for OpenRouter's API, `false` for other providers (none has an endpoint for an
   * API key's quota). Once the client has asked for a snapshot, the agent reads the quota again
   * after every turn and sends `quota/status_update` when it changed.
   */
  quota?: boolean | QuotaSource;
  /**
   * Whether (or how) the agent answers `client.decide()` and `client.decisionModels()`.
   * - `true`: `${baseUrl}/decisions` and `${baseUrl}/models` with the agent's key (default for OpenRouter's API).
   * - `false`: off (default for other chat providers).
   * - A `DecisionProvider` (e.g. from `acp-web/decisions/local`) or `DecisionBackend`: answers
   *   decisions with that backend independently of the chat provider.
   */
  decisions?: boolean | DecisionSource;
  /** The decision model for requests that name none. Default `DEFAULT_DECISION_MODEL`. */
  decisionModel?: string;
  /** Custom `fetch` implementation (useful for unit tests or proxies). */
  fetch?: FetchLike;
}

interface ByokSessionState {
  sessionId: string;
  cwd: string;
  title?: string;
  model: string;
  /** Reasoning effort picked in the Effort option; unset: the model's default. */
  effort?: string;
  /** Sum of the costs the API reported (OpenRouter's `usage.cost`, USD), for `usage_update`. */
  costUsd?: number;
  /** Tokens in context after the last model call (its input + output), for `usage_update`. */
  contextUsed?: number;
  /** Tokens of every model call of the session so far, by model: `usage_update.cumulativeUsage`. */
  tokenTotals?: CumulativeUsage;
  systemPrompt?: string;
  messages: OpenAiChatMessage[];
  updatedAt: string;
  activeController?: AbortController;
  activeTurn?: Promise<void>;
  /** A turn is running (from `running` until `idle`). */
  busy: boolean;
  /** Prompts waiting for the next safe point of the running turn (RFD #1261 `steer`). */
  steers: PendingPrompt[];
  /** Prompts waiting for their own turn after the running one (RFD #1261 `queue`). */
  queued: PendingPrompt[];
}

/** A `session/prompt` not inserted yet: its response is sent on insertion. */
interface PendingPrompt {
  requestId: JsonRpcId;
  blocks: ContentBlock[];
  resolve: (response: PromptResponse) => void;
  reject: (err: Error) => void;
}

interface PersistedSessionSnapshot {
  sessionId: string;
  cwd: string;
  title?: string;
  model: string;
  effort?: string;
  costUsd?: number;
  contextUsed?: number;
  tokenTotals?: CumulativeUsage;
  systemPrompt?: string;
  messages: OpenAiChatMessage[];
  updatedAt: string;
}

/**
 * In-browser (or Node/Bun) BYOK Agent that speaks standard Agent Client Protocol (ACP)
 * over any `AcpTransport` while talking directly to OpenRouter / OpenAI-compatible
 * CORS APIs with streaming text, reasoning chunks, multi-step tool calls, vision
 * attachments, cancellation, and multi-session state.
 */
export class ByokAcpAgent {
  #apiKey: string;
  #defaultModel: string;
  readonly #provider: ByokProvider;
  readonly #baseUrl: string;
  readonly #headers: Record<string, string>;
  readonly #defaultSystemPrompt?: string;
  readonly #inlineTools: AcpToolDefinition[];
  readonly #mcpHandlers: McpHandlerLike[];
  readonly #availableModels: ByokModelOption[];
  readonly #fallbackModels: readonly string[];
  readonly #modelSource: ModelSource | null;
  /** Only the built-in `/models` source is cached: a custom source decides for itself. */
  readonly #cacheModelList: boolean;
  /** Sessions opened (new or resumed) on this agent: the ones a late model list is sent to. */
  readonly #openSessions = new Set<string>();
  readonly #modelFilter: (model: ModelInfo) => boolean;
  readonly #modelListTtlMs: number;
  readonly #describeBenchmarks: boolean;
  /** The provider's list (unfiltered), once loaded. */
  #discoveredModels: ModelInfo[] | null = null;
  #modelDiscovery: Promise<void> | null = null;
  /** Bumped when a load is superseded (new key): an older load's result is dropped. */
  #discoveryGen = 0;
  readonly #maxSteps: number;
  readonly #temperature?: number;
  readonly #maxTokens?: number;
  readonly #sendImagesToModel: boolean;
  readonly #storage?: ByokSessionStorage;
  readonly #storageKey: string;
  readonly #fetch: FetchLike;
  readonly #quotaSource: QuotaSource | null;
  readonly #decisions: boolean | DecisionSource;
  readonly #decisionModel?: string;
  /** The requests for decisions that are under way, by request id. */
  readonly #deciding = new Map<JsonRpcId, AbortController>();
  /** The newest quota snapshot read; answers `quota/status` and feeds `quota/status_update`. */
  #quota: QuotaStatusResponse | null = null;
  /** Reads started / the newest one applied: an older read finishing late never replaces a newer one. */
  #quotaReadSeq = 0;
  #quotaAppliedSeq = 0;
  /** The client asked for the quota on this connection (`quota/status`, answered or not). */
  #quotaWanted = false;
  /** The last snapshot sent on this connection (JSON); `null` before the first. */
  #quotaSent: string | null = null;

  readonly #sessions = new Map<string, ByokSessionState>();
  #resolvedTools: AcpToolDefinition[] | null = null;
  #transport: AcpTransport | null = null;
  #unsubMessage?: () => void;
  #unsubClose?: () => void;
  #sessionCounter = 1;
  #msgCounter = 1;

  constructor(options: ByokAcpAgentOptions) {
    this.#apiKey = options.apiKey;
    this.#defaultModel = options.model;
    this.#provider =
      options.provider ??
      (options.baseUrl?.includes("anthropic.com")
        ? "anthropic"
        : options.baseUrl?.includes("generativelanguage.googleapis.com")
          ? "gemini"
          : "openai");
    const defaultBaseUrl =
      this.#provider === "anthropic"
        ? "https://api.anthropic.com/v1"
        : this.#provider === "gemini"
          ? "https://generativelanguage.googleapis.com/v1beta"
          : "https://openrouter.ai/api/v1";
    this.#baseUrl = (options.baseUrl ?? defaultBaseUrl).replace(/\/+$/, "");
    this.#headers = { ...options.headers };
    this.#defaultSystemPrompt = options.systemPrompt;
    this.#inlineTools = [...(options.tools ?? [])];
    this.#mcpHandlers = [...(options.mcpHandlers ?? [])];
    this.#availableModels = options.availableModels ?? [];
    this.#fallbackModels = options.fallbackModels ?? [];
    const discover = options.discoverModels ?? this.#availableModels.length === 0;
    this.#modelSource = typeof discover === "function" ? discover : discover ? (o) => fetchModelList(o) : null;
    this.#cacheModelList = discover === true;
    this.#modelFilter = options.modelFilter ?? isChatModel;
    this.#modelListTtlMs = options.modelListTtlMs ?? DEFAULT_MODEL_LIST_TTL_MS;
    this.#describeBenchmarks = options.describeBenchmarks ?? false;
    this.#maxSteps = Math.max(1, options.maxSteps ?? 12);
    this.#temperature = options.temperature;
    this.#maxTokens = options.maxTokens;
    this.#sendImagesToModel = options.sendImagesToModel ?? true;
    this.#storage = options.storage;
    this.#storageKey = options.storageKey ?? "acp-web:byok";
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const quota = options.quota ?? (this.#provider === "openai" && isOpenRouterUrl(this.#baseUrl));
    this.#quotaSource = typeof quota === "function" ? quota : quota ? (o) => fetchOpenRouterQuota(o) : null;
    this.#decisions = options.decisions ?? (this.#provider === "openai" && isOpenRouterUrl(this.#baseUrl));
    this.#decisionModel = options.decisionModel;

    this.#restoreSessions();
  }

  /** Updates the BYOK API key at runtime (e.g. when the user enters or rotates their key in UI settings). */
  setApiKey(apiKey: string): void {
    this.#apiKey = apiKey;
    // A list that failed or is still loading (e.g. without a key) is loaded again with the new
    // key, and reaches the open sessions as a `config_option_update`.
    if (!this.#discoveredModels && this.#modelDiscovery) {
      this.#discoveryGen++;
      this.#modelDiscovery = null;
      this.#ensureModelDiscovery();
    }
    // Another account: its quota replaces the old key's (sent once the client asked for the quota).
    if (this.#quotaSource) {
      this.#quota = null;
      this.#quotaAppliedSeq = this.#quotaReadSeq;
      void this.#pushQuota();
    }
  }

  /** Updates the default model used for newly created sessions. */
  setDefaultModel(model: string): void {
    this.#defaultModel = model;
  }

  /** Returns a shallow copy of the stored OpenAI message history for a session. */
  getSessionHistory(sessionId: string): OpenAiChatMessage[] {
    const s = this.#sessions.get(sessionId);
    return s ? [...s.messages] : [];
  }

  /** Stops the running turn of every session, as `session/cancel` does for one. */
  cancelTurns(): void {
    for (const session of this.#sessions.values()) session.activeController?.abort();
  }

  /**
   * Attaches this agent to the agent-side `AcpTransport`. The returned function detaches it, which
   * drops waiting prompts but lets a running turn finish: call {@link cancelTurns} to stop it.
   */
  attach(transport: AcpTransport): () => void {
    this.#unsubMessage?.();
    this.#unsubClose?.();
    this.#dropDecisions();
    this.#transport = transport;
    // A new connection starts without a snapshot.
    this.#quotaWanted = false;
    this.#quotaSent = null;
    this.#unsubMessage = transport.onMessage((msg) => {
      void this.#handleMessage(msg, transport);
    });
    this.#unsubClose = transport.onClose?.(() => this.#dropPendingRequests());
    return () => {
      this.#unsubMessage?.();
      this.#unsubMessage = undefined;
      this.#unsubClose?.();
      this.#unsubClose = undefined;
      this.#transport = null;
      this.#openSessions.clear();
      this.#dropPendingRequests();
    };
  }

  #dropDecisions(): void {
    for (const controller of this.#deciding.values()) controller.abort();
    this.#deciding.clear(); // the next connection counts its ids anew
  }

  /** Prompts of a closed connection are dropped, never inserted (RFD #1261); nobody waits for its decisions. */
  #dropPendingRequests(): void {
    this.#dropDecisions();
    for (const session of this.#sessions.values()) {
      session.steers.length = 0;
      session.queued.length = 0;
    }
  }

  async #getTools(): Promise<AcpToolDefinition[]> {
    if (this.#resolvedTools) return this.#resolvedTools;
    const all: AcpToolDefinition[] = [...this.#inlineTools];
    for (const handler of this.#mcpHandlers) {
      const discovered = await toolsFromMcpHandler(handler);
      all.push(...discovered);
    }
    this.#resolvedTools = all;
    return all;
  }

  #send(msg: JsonRpcMessage): void {
    if (!this.#transport) return;
    void Promise.resolve(this.#transport.send(msg)).catch(() => {
      // Transport may already be closed
    });
  }

  #emitUpdate(sessionId: string, update: SessionUpdate): void {
    this.#send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    });
  }

  /** Reads the provider's quota; the newest read wins, a read for a replaced key is redone. */
  async #readQuota(): Promise<QuotaStatusResponse> {
    const source = this.#quotaSource!;
    const seq = ++this.#quotaReadSeq;
    const apiKey = this.#apiKey;
    const pools = await source({
      baseUrl: this.#baseUrl,
      apiKey,
      headers: this.#headers,
      fetch: this.#fetch,
    });
    if (apiKey !== this.#apiKey) return this.#readQuota();
    if (seq > this.#quotaAppliedSeq) {
      this.#quotaAppliedSeq = seq;
      this.#quota = { pools: Array.isArray(pools) ? pools : [] };
    }
    return this.#quota ?? { pools: [] };
  }

  /**
   * Reads the quota again and sends `quota/status_update` when the snapshot differs from the last
   * one sent. Only once the client asked for the quota (`quota/status`) on this connection: a
   * client that never asked gets no updates and costs no requests. A failed read sends nothing.
   */
  async #pushQuota(): Promise<void> {
    if (!this.#quotaSource || !this.#transport || !this.#quotaWanted) return;
    if (!this.#apiKey) {
      this.#quota = { pools: [] }; // the key was removed: no account, no quota data
    } else {
      try {
        await this.#readQuota();
      } catch {
        return;
      }
    }
    if (!this.#quota || !this.#quotaWanted) return;
    const json = JSON.stringify(this.#quota);
    if (json === this.#quotaSent) return;
    this.#quotaSent = json;
    this.#send({ jsonrpc: "2.0", method: "quota/status_update", params: this.#quota });
  }

  /**
   * The error's `poolId` / `meterId` as the client's snapshot has them: a pool the snapshot doesn't
   * list is left out (the RFD), the meter is the pool's exceeded one that resets last.
   */
  #quotaErrorData(data: QuotaExceededErrorData | undefined): QuotaExceededErrorData | undefined {
    if (!data) return undefined;
    // The snapshot the client holds: the last one sent.
    const held = this.#quotaSent !== null ? (JSON.parse(this.#quotaSent) as QuotaStatusResponse) : null;
    const pool = held?.pools.find((p) => p.poolId === data.poolId);
    const exceeded = (pool?.meters ?? [])
      .filter((m) => m.status === "exceeded")
      .sort((a, b) => (a.resetsAt ?? "").localeCompare(b.resetsAt ?? ""));
    const meter = exceeded[exceeded.length - 1];
    const resetsAt = data.resetsAt ?? meter?.resetsAt ?? undefined;
    return {
      ...(pool ? { poolId: pool.poolId } : {}),
      ...(meter ? { meterId: meter.meterId } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    };
  }

  get #modelListCacheKey(): string {
    // v2: entries carry reasoning efforts (acp-web 0.8); older cached lists are loaded again.
    return `${this.#storageKey}:models:v2:${this.#provider}:${this.#baseUrl}`;
  }

  /**
   * Starts loading the provider's model list once (a fresh cached list is used at once). When it
   * arrives, every session gets the new Model option; when it fails, `availableModels` stays.
   */
  #ensureModelDiscovery(): void {
    if (!this.#modelSource || this.#discoveredModels || this.#modelDiscovery) return;
    const cached = this.#cacheModelList ? this.#readCachedModelList() : null;
    if (cached) {
      this.#discoveredModels = cached;
      this.#replaceMissingDefault(cached);
      return;
    }
    const source = this.#modelSource;
    const gen = this.#discoveryGen;
    // `.then` first: a source that throws synchronously must not fail the session request.
    this.#modelDiscovery = Promise.resolve()
      .then(() =>
        source({
          baseUrl: this.#baseUrl,
          apiKey: this.#apiKey,
          protocol: this.#provider,
          headers: this.#headers,
          fetch: this.#fetch,
        }),
      )
      .then((models) => {
        if (gen !== this.#discoveryGen || !Array.isArray(models) || models.length === 0) return;
        this.#discoveredModels = models;
        this.#replaceMissingDefault(models);
        if (this.#cacheModelList) this.#writeCachedModelList(models);
        for (const sessionId of this.#openSessions) {
          const session = this.#sessions.get(sessionId);
          if (!session) continue;
          this.#emitUpdate(session.sessionId, {
            sessionUpdate: "config_option_update",
            configOptions: this.#buildConfigOptions(session),
          });
          // The list brings the context window: usage kept from before (a resumed session, a
          // prompt answered before the list arrived) can be reported now.
          this.#emitUsageUpdate(session);
        }
      })
      // No list (offline, no key, another shape) or a throwing `modelFilter`: `availableModels` stays.
      .catch(() => {});
  }

  /** The provider no longer has the default model: new and open sessions with it get a fallback. */
  #replaceMissingDefault(models: ModelInfo[]): void {
    const missing = this.#defaultModel;
    const listed = (id: string) => models.some((m) => m.id === id);
    if (listed(missing)) return;
    const next = this.#fallbackModels.find(listed);
    if (!next) return;
    this.#defaultModel = next;
    for (const sessionId of this.#openSessions) {
      const session = this.#sessions.get(sessionId);
      if (session?.model === missing) session.model = next;
    }
  }

  #readCachedModelList(): ModelInfo[] | null {
    if (!this.#storage) return null;
    try {
      const raw = this.#storage.getItem(this.#modelListCacheKey);
      if (!raw) return null;
      const cached = JSON.parse(raw) as { baseUrl?: string; fetchedAt?: number; models?: ModelInfo[] };
      const fresh =
        cached.baseUrl === this.#baseUrl &&
        typeof cached.fetchedAt === "number" &&
        Date.now() - cached.fetchedAt < this.#modelListTtlMs;
      return fresh && Array.isArray(cached.models) && cached.models.length > 0 ? cached.models : null;
    } catch {
      return null;
    }
  }

  #writeCachedModelList(models: ModelInfo[]): void {
    if (!this.#storage) return;
    try {
      this.#storage.setItem(
        this.#modelListCacheKey,
        JSON.stringify({ baseUrl: this.#baseUrl, fetchedAt: Date.now(), models }),
      );
    } catch {
      // Ignore quota errors: the list is loaded again next time
    }
  }

  #buildConfigOptions(session: ByokSessionState): SessionConfigOption[] {
    this.#ensureModelDiscovery();
    let discovered: ModelInfo[] | undefined;
    try {
      discovered = this.#discoveredModels?.filter(this.#modelFilter);
    } catch {
      discovered = undefined; // a throwing `modelFilter`: the given models, not a broken session
    }
    const models = discovered && discovered.length > 0 ? discovered : this.#availableModels;
    const choices: SessionConfigSelectOption[] = models.map((m) => {
      const facts = describeModel(m, { benchmarks: this.#describeBenchmarks });
      const description = [facts, m.description].filter(Boolean).join("\n\n");
      return {
        value: m.id,
        name: m.name ?? m.id,
        ...(description ? { description } : {}),
        ...(m.benchmarks ? { _meta: { [BENCHMARKS_META_KEY]: m.benchmarks } } : {}),
      };
    });
    if (!choices.some((o) => o.value === session.model)) {
      choices.unshift({ value: session.model, name: session.model });
    }
    return [
      {
        configId: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: session.model,
        options: groupModelChoices(choices),
      },
      ...this.#effortOption(session),
    ];
  }

  /**
   * Sets one config option of a session. Returns what was set, `"refused"` for a value the
   * option does not take now, or `"unknown"` for an option (or value type) the agent does not have.
   */
  #setConfigValue(
    session: ByokSessionState,
    entry: { configId?: unknown; type?: unknown; value?: unknown },
  ): "model" | "effort" | "refused" | "unknown" {
    const value = entry.value;
    if (entry.type !== "id" || typeof value !== "string") return "unknown";
    if (entry.configId === "effort") {
      const efforts = this.#effortsOf(session.model);
      if (value !== "default" && !efforts?.includes(value)) return "refused";
      session.effort = value === "default" ? undefined : value;
      return "effort";
    }
    if (entry.configId === "model") {
      session.model = value;
      // An effort the new model doesn't take goes back to the model's default (only when its
      // levels are known: before the list arrives the pick is kept, and sent once they are).
      const efforts = this.#effortsOf(session.model);
      if (session.effort && efforts && !efforts.includes(session.effort)) {
        session.effort = undefined;
      }
      return "model";
    }
    return "unknown";
  }

  /**
   * The initial `configOptions` of a session setup request. An entry that is no object with a
   * `configId`, or a second entry for the same option, fails the request with `-32602`.
   */
  #initialConfigOptions(raw: unknown): { configId: string; type?: unknown; value?: unknown }[] {
    if (raw === undefined || raw === null) return [];
    const invalid = (message: string) => Object.assign(new Error(message), { code: -32602 });
    if (!Array.isArray(raw)) throw invalid("configOptions must be an array");
    const seen = new Set<string>();
    return raw.map((entry: unknown) => {
      const configId = (entry as { configId?: unknown } | null)?.configId;
      if (typeof configId !== "string") throw invalid("A configOptions entry needs a configId");
      if (seen.has(configId)) throw invalid(`Two initial values for config option "${configId}"`);
      seen.add(configId);
      return entry as { configId: string; type?: unknown; value?: unknown };
    });
  }

  /** The model's info from the provider's list or `availableModels`. */
  #modelInfo(modelId: string): ModelInfo | undefined {
    return this.#discoveredModels?.find((m) => m.id === modelId) ?? this.#availableModels.find((m) => m.id === modelId);
  }

  /** Effort levels the model accepts, when its list says so (OpenRouter), over the OpenAI wire. */
  #effortsOf(modelId: string): string[] | undefined {
    if (this.#provider !== "openai") return undefined;
    const efforts = this.#modelInfo(modelId)?.reasoningEfforts;
    return efforts && efforts.length > 0 ? efforts : undefined;
  }

  /**
   * ACP `usage_update` (session state, a patch in ACP v2): tokens in context, the model's context
   * window, the session's cost so far when the API reports one, and its running token total
   * (`cumulativeUsage`, split by model). Sent once there is usage to report; `size` is `null`
   * while the window is unknown (no model list yet, or a model the list doesn't size), which
   * clears a window shown for an earlier model.
   */
  #emitUsageUpdate(session: ByokSessionState): void {
    if (session.contextUsed === undefined && session.costUsd === undefined && session.tokenTotals === undefined) {
      return;
    }
    this.#emitUpdate(session.sessionId, {
      sessionUpdate: "usage_update",
      ...(session.contextUsed !== undefined ? { used: session.contextUsed } : {}),
      size: this.#modelInfo(session.model)?.contextLength || null,
      ...(session.costUsd !== undefined ? { cost: { amount: roundCost(session.costUsd), currency: "USD" } } : {}),
      ...(session.tokenTotals ? { cumulativeUsage: session.tokenTotals } : {}),
    });
  }

  /** The Effort option (ACP category `thought_level`), only for models with known levels. */
  #effortOption(session: ByokSessionState): SessionConfigOption[] {
    const efforts = this.#effortsOf(session.model);
    if (!efforts) return [];
    const fallback = this.#modelInfo(session.model)?.defaultEffort;
    return [
      {
        configId: "effort",
        name: "Effort",
        description: "How much the model reasons before answering (more is slower and costs more).",
        category: "thought_level",
        type: "select",
        // A stored level the model no longer lists shows (and is sent) as the default.
        currentValue: session.effort && efforts.includes(session.effort) ? session.effort : "default",
        options: [
          { value: "default", name: fallback ? `Default (${fallback})` : "Default" },
          ...efforts.map((e) => ({ value: e, name: e })),
        ],
      },
    ];
  }

  #persistSessions(): void {
    if (!this.#storage) return;
    try {
      const data: PersistedSessionSnapshot[] = Array.from(this.#sessions.values()).map((s) => ({
        sessionId: s.sessionId,
        cwd: s.cwd,
        title: s.title,
        model: s.model,
        effort: s.effort,
        costUsd: s.costUsd,
        contextUsed: s.contextUsed,
        tokenTotals: s.tokenTotals,
        systemPrompt: s.systemPrompt,
        messages: s.messages,
        updatedAt: s.updatedAt,
      }));
      this.#storage.setItem(this.#storageKey, JSON.stringify(data));
    } catch {
      // Ignore quota / serialization errors in storage
    }
  }

  #restoreSessions(): void {
    if (!this.#storage) return;
    try {
      const raw = this.#storage.getItem(this.#storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as PersistedSessionSnapshot[];
      if (!Array.isArray(parsed)) return;
      for (const snap of parsed) {
        if (!snap?.sessionId || !Array.isArray(snap.messages)) continue;
        this.#sessions.set(snap.sessionId, {
          sessionId: snap.sessionId,
          cwd: snap.cwd ?? "/",
          title: snap.title,
          model: snap.model ?? this.#defaultModel,
          ...(typeof snap.effort === "string" && snap.effort && snap.effort !== "default"
            ? { effort: snap.effort }
            : {}),
          ...(typeof snap.costUsd === "number" ? { costUsd: snap.costUsd } : {}),
          ...(typeof snap.contextUsed === "number" ? { contextUsed: snap.contextUsed } : {}),
          ...(typeof snap.tokenTotals?.totalTokens === "number" ? { tokenTotals: snap.tokenTotals } : {}),
          systemPrompt: snap.systemPrompt,
          busy: false,
          steers: [],
          queued: [],
          messages: snap.messages,
          updatedAt: snap.updatedAt ?? new Date().toISOString(),
        });
      }
    } catch {
      // Ignore corrupt stored state
    }
  }

  async #handleMessage(msg: JsonRpcMessage, transport: AcpTransport): Promise<void> {
    // Notifications
    if ("method" in msg && !("id" in msg)) {
      if (msg.method === "session/cancel") {
        // Stops the running turn; waiting steers and queued prompts still go next.
        const sid = (msg.params as { sessionId?: string } | undefined)?.sessionId;
        if (sid) {
          this.#sessions.get(sid)?.activeController?.abort();
        }
      } else if (msg.method === "$/cancel_request") {
        const requestId = (msg.params as { requestId?: JsonRpcId } | undefined)?.requestId;
        if (requestId !== undefined) {
          this.#deciding.get(requestId)?.abort();
          this.#withdrawPrompt(requestId);
        }
      }
      return;
    }

    // Requests
    if ("method" in msg && "id" in msg) {
      const req = msg as JsonRpcRequest;
      // Its id means nothing to another client that was attached meanwhile
      const answer = (response: JsonRpcMessage) => {
        if (this.#transport === transport) this.#send(response);
      };
      try {
        let result = await this.#dispatchRequest(req);
        if (req.method === "quota/status") {
          // At least as recent as any update sent meanwhile (the RFD's ordering rule).
          result = this.#quota ?? result;
          this.#quotaSent = JSON.stringify(result);
        }
        answer({ jsonrpc: "2.0", id: req.id, result });
      } catch (err) {
        const code = typeof (err as { code?: unknown })?.code === "number" ? (err as { code: number }).code : -32603;
        const data = (err as { data?: unknown })?.data;
        const message = err instanceof Error ? err.message : String(err);
        answer({
          jsonrpc: "2.0",
          id: req.id,
          error: { code, message, ...(data !== undefined ? { data } : {}) },
        });
      }
    }
  }

  async #dispatchRequest(req: JsonRpcRequest): Promise<unknown> {
    const params = (req.params ?? {}) as Record<string, unknown>;

    switch (req.method) {
      case "initialize": {
        const res: InitializeResponse = {
          protocolVersion: PROTOCOL_VERSION,
          info: {
            name: "acp-web-byok",
            title: "BYOK Browser Agent",
            version: VERSION,
          },
          capabilities: {
            session: {
              prompt: {
                image: {},
                embeddedContext: {},
                delivery: { steer: {}, queue: {} },
              },
              systemPrompt: {
                mode: {
                  override: {},
                },
              },
              options: {},
            },
            ...(this.#quotaSource ? { quota: {} } : {}),
            ...(this.#decisions
              ? {
                  _meta: {
                    [DECISIONS_CAPABILITY]:
                      isDecisionProvider(this.#decisions) && !this.#decisions.models ? {} : { models: {} },
                  },
                }
              : {}),
          },
        };
        return res;
      }

      case "quota/status": {
        if (!this.#quotaSource) {
          throw Object.assign(new Error(`Method not found: ${req.method}`), { code: -32601 });
        }
        if (!this.#apiKey) {
          throw Object.assign(new Error("Authentication required: no API key for the quota status."), {
            code: -32000,
          });
        }
        this.#quotaWanted = true;
        return await this.#readQuota();
      }

      case "session/new": {
        const p = params as unknown as NewSessionRequest;
        const sessionId =
          typeof globalThis.crypto?.randomUUID === "function"
            ? `byok_${globalThis.crypto.randomUUID()}`
            : `byok_${Date.now()}_${this.#sessionCounter++}`;
        const initial = this.#initialConfigOptions(p.configOptions);
        const systemPrompt = resolveSessionSystemPrompt(this.#defaultSystemPrompt, p.systemPrompt);
        const messages: OpenAiChatMessage[] = [];
        if (systemPrompt) {
          messages.push({ role: "system", content: systemPrompt });
        }
        const session: ByokSessionState = {
          sessionId,
          cwd: typeof p.cwd === "string" && p.cwd ? p.cwd : "/",
          model: this.#defaultModel,
          systemPrompt,
          messages,
          updatedAt: new Date().toISOString(),
          busy: false,
          steers: [],
          queued: [],
        };
        // In order; an option or value the agent does not have is ignored.
        for (const entry of initial) this.#setConfigValue(session, entry);
        this.#sessions.set(sessionId, session);
        this.#persistSessions();

        // Warm tool discovery so errors surface early
        await this.#getTools();

        // Open from its response on: a late model list is sent to it after that.
        this.#openSessions.add(sessionId);
        const res: NewSessionResponse = {
          sessionId,
          configOptions: this.#buildConfigOptions(session),
        };
        return res;
      }

      case "session/resume": {
        const p = params as unknown as ResumeSessionRequest;
        const session = this.#sessions.get(p.sessionId);
        if (!session) {
          throw Object.assign(new Error(`Unknown session "${p.sessionId}"`), {
            code: -32002,
            data: { sessionId: p.sessionId },
          });
        }
        const initial = this.#initialConfigOptions(p.configOptions);
        if (p.systemPrompt !== undefined && p.systemPrompt !== null) {
          const resolved = resolveSessionSystemPrompt(this.#defaultSystemPrompt, p.systemPrompt);
          session.systemPrompt = resolved;
          if (resolved) {
            if (session.messages[0]?.role === "system") {
              session.messages[0] = { role: "system", content: resolved };
            } else {
              session.messages.unshift({ role: "system", content: resolved });
            }
          }
          this.#persistSessions();
        }
        if (p.replayFrom != null) {
          if (p.replayFrom.type !== "start") {
            throw Object.assign(new Error(`Unsupported replayFrom type "${String(p.replayFrom.type)}"`), {
              code: -32602,
            });
          }
          for (const msg of session.messages) {
            if (msg.role === "user") {
              const blocks = openAiContentToContentBlocks(msg.content);
              if (blocks.length > 0) {
                this.#emitUpdate(session.sessionId, {
                  sessionUpdate: "user_message",
                  messageId: `byok_replay_${this.#msgCounter++}`,
                  content: blocks,
                });
              }
            } else if (msg.role === "assistant" && typeof msg.content === "string" && msg.content) {
              this.#emitUpdate(session.sessionId, {
                sessionUpdate: "agent_message",
                messageId: `byok_replay_${this.#msgCounter++}`,
                content: [{ type: "text", text: msg.content }],
              });
            }
          }
          this.#emitUpdate(session.sessionId, { sessionUpdate: "replay_complete" });
        }
        this.#emitUpdate(session.sessionId, {
          sessionUpdate: "state_update",
          state: session.activeController ? "running" : "idle",
        });
        let changed = false;
        for (const entry of initial) {
          const set = this.#setConfigValue(session, entry);
          if (set === "model" || set === "effort") changed = true;
        }
        if (changed) {
          session.updatedAt = new Date().toISOString();
          this.#persistSessions();
        }
        this.#openSessions.add(session.sessionId);
        this.#emitUsageUpdate(session);
        const res: ResumeSessionResponse = {
          configOptions: this.#buildConfigOptions(session),
        };
        return res;
      }

      case "session/options": {
        const p = params as unknown as SessionOptionsRequest;
        let session: ByokSessionState | undefined;
        if (p.sessionId !== undefined && p.sessionId !== null) {
          session = this.#sessions.get(p.sessionId);
          if (!session) {
            throw Object.assign(new Error(`Unknown session "${p.sessionId}"`), {
              code: -32002,
              data: { sessionId: p.sessionId },
            });
          }
        }
        // A session yet to start: the default model, nothing stored and nothing sent.
        session ??= {
          sessionId: "",
          cwd: typeof p.cwd === "string" && p.cwd ? p.cwd : "/",
          model: this.#defaultModel,
          messages: [],
          updatedAt: "",
          busy: false,
          steers: [],
          queued: [],
        };
        const res: SessionOptionsResponse = { configOptions: this.#buildConfigOptions(session) };
        return res;
      }

      case "session/list": {
        const p = params as unknown as ListSessionsRequest;
        const cwdFilter = typeof p.cwd === "string" ? p.cwd : undefined;
        const res: ListSessionsResponse = {
          sessions: Array.from(this.#sessions.values())
            .filter((s) => (cwdFilter ? s.cwd === cwdFilter : true))
            .map((s) => ({
              sessionId: s.sessionId,
              title: s.title ?? null,
              cwd: s.cwd,
              updatedAt: s.updatedAt,
            })),
        };
        return res;
      }

      case "session/set_config_option": {
        const p = params as unknown as SetSessionConfigOptionRequest;
        const session = this.#sessions.get(p.sessionId);
        if (!session) {
          throw Object.assign(new Error(`Unknown session "${p.sessionId}"`), {
            code: -32002,
            data: { sessionId: p.sessionId },
          });
        }
        const set = this.#setConfigValue(session, p);
        if (set === "refused") {
          throw Object.assign(new Error(`Effort "${String(p.value)}" is not offered for ${session.model}`), {
            code: -32602,
          });
        }
        if (set === "model" || set === "effort") {
          if (set === "model") this.#emitUsageUpdate(session);
          session.updatedAt = new Date().toISOString();
          const configOptions = this.#buildConfigOptions(session);
          this.#persistSessions();
          this.#emitUpdate(session.sessionId, {
            sessionUpdate: "config_option_update",
            configOptions,
          });
          const res: SetSessionConfigOptionResponse = { configOptions };
          return res;
        }
        throw Object.assign(new Error(`Unsupported configId "${p.configId}"`), { code: -32602 });
      }

      case "session/close": {
        const sid = String(params.sessionId ?? "");
        const session = this.#sessions.get(sid);
        if (session) {
          // Gone first: a prompt arriving while the turn winds down gets "Unknown session" and
          // the ending turn starts no next one.
          this.#sessions.delete(sid);
          this.#openSessions.delete(sid);
          this.#persistSessions();
          for (const pending of [...session.steers.splice(0), ...session.queued.splice(0)]) {
            pending.reject(Object.assign(new Error("Session closed"), { code: -32000 }));
          }
          if (session.activeController) {
            session.activeController.abort();
            await session.activeTurn?.catch(() => {});
          }
        }
        const res: CloseSessionResponse = {};
        return res;
      }

      case "session/prompt": {
        return this.#startPrompt(params as unknown as PromptRequest, req.id);
      }

      case DECISIONS_METHOD:
      case DECISION_MODELS_METHOD: {
        if (!this.#decisions) {
          throw Object.assign(new Error(`Method not found: ${req.method}`), { code: -32601 });
        }
        const controller = new AbortController();
        this.#deciding.set(req.id, controller);
        try {
          if (isDecisionProvider(this.#decisions)) {
            const routedParams =
              req.method === DECISIONS_METHOD &&
              this.#decisionModel &&
              typeof params === "object" &&
              params !== null &&
              !Array.isArray(params) &&
              !("model" in params && (params as { model?: unknown }).model)
                ? { ...params, model: this.#decisionModel }
                : params;
            return await answerDecisionsMethod(this.#decisions, req.method, routedParams, controller.signal);
          }
          const backend =
            this.#decisions === true
              ? {
                  apiKey: this.#apiKey,
                  baseUrl: this.#baseUrl,
                  model: this.#decisionModel,
                  headers: this.#headers,
                  fetch: this.#fetch,
                }
              : {
                  model: this.#decisionModel,
                  fetch: this.#fetch,
                  ...this.#decisions,
                };
          return await answerDecisionsMethod(backend, req.method, params, controller.signal);
        } finally {
          if (this.#deciding.get(req.id) === controller) this.#deciding.delete(req.id);
        }
      }

      default:
        throw Object.assign(new Error(`Method not found: ${req.method}`), { code: -32601 });
    }
  }

  #startPrompt(params: PromptRequest, requestId: JsonRpcId): Promise<PromptResponse> {
    const session = this.#sessions.get(params.sessionId);
    if (!session) {
      throw Object.assign(new Error(`Unknown session "${params.sessionId}"`), {
        code: -32002,
        data: { sessionId: params.sessionId },
      });
    }
    if (!this.#apiKey) {
      throw Object.assign(new Error("Missing API key for ByokAcpAgent. Provide options.apiKey or call setApiKey()."), {
        code: -32001,
      });
    }
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    if (blocks.length === 0) {
      throw Object.assign(new Error("Prompt content must not be empty"), { code: -32602 });
    }
    const delivery = params.delivery ?? null;
    if (delivery !== null && delivery !== "steer" && delivery !== "queue") {
      throw Object.assign(new Error(`Unsupported prompt delivery ${JSON.stringify(delivery)}`), {
        code: -32602,
      });
    }

    // The response goes out once the message is inserted (ACP v2), which for a waiting
    // steer or queued prompt is later.
    return new Promise<PromptResponse>((resolve, reject) => {
      const pending: PendingPrompt = { requestId, blocks, resolve, reject };
      if (!session.busy) {
        this.#startTurn(session, [pending]);
      } else if (delivery === "queue") {
        session.queued.push(pending);
      } else if (delivery === "steer") {
        session.steers.push(pending);
      } else {
        // No delivery while busy (this agent's own behaviour): stop the running turn and
        // start the next one with this prompt.
        session.steers.push(pending);
        session.activeController?.abort();
      }
    });
  }

  /** `$/cancel_request` on a waiting prompt: withdrawn with `-32800`, nothing inserted. */
  #withdrawPrompt(requestId: JsonRpcId): void {
    for (const session of this.#sessions.values()) {
      for (const list of [session.steers, session.queued]) {
        const idx = list.findIndex((p) => p.requestId === requestId);
        if (idx < 0) continue;
        const [pending] = list.splice(idx, 1);
        pending!.reject(Object.assign(new Error("Prompt withdrawn"), { code: REQUEST_CANCELLED }));
        return;
      }
    }
  }

  #startTurn(session: ByokSessionState, prompts: PendingPrompt[]): void {
    session.busy = true;
    const controller = new AbortController();
    session.activeController = controller;
    const turn = this.#runPromptTurn(session, prompts, controller).finally(() => {
      session.busy = false;
      void this.#pushQuota();
      if (!this.#sessions.has(session.sessionId)) return;
      // Waiting steers start the next turn together, then each queued prompt gets its own.
      const next = session.steers.length > 0 ? session.steers.splice(0) : session.queued.splice(0, 1);
      if (next.length > 0) this.#startTurn(session, next);
    });
    session.activeTurn = turn;
    turn.catch(() => {});
  }

  /** Inserts user messages: answers their `session/prompt`, echoes them and adds them to the history. */
  #insertPrompts(session: ByokSessionState, prompts: PendingPrompt[]): void {
    for (const pending of prompts) {
      const messageId = `byok_msg_${this.#msgCounter++}`;
      pending.resolve({ messageId });
      this.#emitUpdate(session.sessionId, {
        sessionUpdate: "user_message",
        messageId,
        content: pending.blocks,
      });
      session.messages.push({ role: "user", content: contentBlocksToOpenAiContent(pending.blocks) });
    }
    session.updatedAt = new Date().toISOString();
  }

  async #runPromptTurn(
    session: ByokSessionState,
    prompts: PendingPrompt[],
    controller: AbortController,
  ): Promise<void> {
    this.#insertPrompts(session, prompts);
    const blocks = prompts.flatMap((p) => p.blocks);

    if (!session.title) {
      const firstText = blocks
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text.trim())
        .join(" ")
        .trim();
      if (firstText) {
        session.title = firstText.length > 60 ? `${firstText.slice(0, 57)}...` : firstText;
        this.#emitUpdate(session.sessionId, {
          sessionUpdate: "session_info_update",
          title: session.title,
          updatedAt: session.updatedAt,
        });
      }
    }

    this.#emitUpdate(session.sessionId, { sessionUpdate: "state_update", state: "running" });

    let turnUsage: Usage | null = null;
    let stopReason: StopReason = "end_turn";

    try {
      const tools = await this.#getTools();
      const toolMap = new Map(tools.map((t) => [t.name, t]));
      const openAiTools =
        tools.length > 0
          ? tools.map((t) => ({
              type: "function" as const,
              function: {
                name: t.name,
                description: t.description ?? "",
                parameters: t.inputSchema ?? { type: "object", properties: {} },
              },
            }))
          : undefined;

      for (let step = 0; step < this.#maxSteps; step++) {
        if (controller.signal.aborted) {
          stopReason = "cancelled";
          break;
        }
        // Safe point between model requests: waiting steers join the turn here.
        if (step > 0 && session.steers.length > 0) {
          this.#insertPrompts(session, session.steers.splice(0));
        }

        const msgId = `byok_msg_${this.#msgCounter++}`;
        const thoughtId = `byok_thought_${this.#msgCounter++}`;

        // The model of this call: an option change while it streams is for the next one.
        const callModel = session.model;
        const stepRes =
          this.#provider === "anthropic"
            ? await this.#streamAnthropicCompletion(session, tools, controller.signal, msgId, thoughtId)
            : this.#provider === "gemini"
              ? await this.#streamGeminiCompletion(session, tools, controller.signal, msgId, thoughtId)
              : await this.#streamCompletion(session, openAiTools, controller.signal, msgId, thoughtId);

        if (stepRes.usage) {
          const { costUsd, ...call } = stepRes.usage;
          // One update per model call, as soon as the API reported it (never the same tokens
          // twice); the session's total goes out with the `usage_update` after it.
          this.#emitUpdate(session.sessionId, {
            sessionUpdate: "token_usage",
            usage: call,
            model: callModel,
          });
          turnUsage = addUsage(turnUsage, call);
          session.tokenTotals = addToTotals(session.tokenTotals, call, callModel);
          session.contextUsed = call.inputTokens + call.outputTokens || call.totalTokens;
          if (typeof costUsd === "number") session.costUsd = (session.costUsd ?? 0) + costUsd;
          this.#emitUsageUpdate(session);
        }

        // Record assistant message in history
        const assistantMsg: OpenAiChatMessage = {
          role: "assistant",
          content: stepRes.text || (stepRes.toolCalls.length > 0 ? null : ""),
          ...(stepRes.toolCalls.length > 0 ? { tool_calls: stepRes.toolCalls } : {}),
        };
        session.messages.push(assistantMsg);
        session.updatedAt = new Date().toISOString();

        // Every tool call in the history needs a tool result, or providers reject the next request.
        const answered = new Set<string>();
        const answerSkippedToolCalls = () => {
          for (const tc of stepRes.toolCalls) {
            if (answered.has(tc.id)) continue;
            session.messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: "Tool call cancelled before it ran.",
            });
          }
        };

        if (controller.signal.aborted) {
          answerSkippedToolCalls();
          stopReason = "cancelled";
          break;
        }

        if (stepRes.toolCalls.length === 0) {
          stopReason = mapFinishReason(stepRes.finishReason);
          break;
        }

        // Execute requested tools and feed results back into conversation history
        const visionAttachments: ChatMessageContentPart[] = [];

        for (const tc of stepRes.toolCalls) {
          if (controller.signal.aborted) {
            stopReason = "cancelled";
            break;
          }

          const toolDef = toolMap.get(tc.function.name);
          let parsedArgs: Record<string, unknown> = {};
          let parseError: string | undefined;
          try {
            const raw = tc.function.arguments.trim();
            parsedArgs = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          } catch (err) {
            parseError = `Invalid JSON arguments for tool "${tc.function.name}": ${
              err instanceof Error ? err.message : String(err)
            }`;
          }

          this.#emitUpdate(session.sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: tc.id,
            name: tc.function.name,
            title: tc.function.name,
            kind: "execute",
            status: "in_progress",
            rawInput: parseError ? tc.function.arguments : parsedArgs,
          });

          let blocksOut: ContentBlock[] = [];
          let isError = false;

          if (parseError) {
            isError = true;
            blocksOut = [{ type: "text", text: parseError }];
          } else if (!toolDef) {
            isError = true;
            blocksOut = [{ type: "text", text: `Unknown tool: "${tc.function.name}"` }];
          } else {
            try {
              const rawResult = await toolDef.execute(parsedArgs, {
                sessionId: session.sessionId,
                toolCallId: tc.id,
                signal: controller.signal,
              });
              if (typeof rawResult === "string") {
                blocksOut = [{ type: "text", text: rawResult }];
              } else if (Array.isArray(rawResult)) {
                blocksOut = rawResult;
              } else {
                blocksOut = rawResult.content;
                isError = Boolean(rawResult.isError);
              }
            } catch (err) {
              isError = true;
              blocksOut = [
                {
                  type: "text",
                  text: `Tool "${tc.function.name}" threw: ${err instanceof Error ? err.message : String(err)}`,
                },
              ];
            }
          }

          this.#emitUpdate(session.sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: tc.id,
            name: tc.function.name,
            title: tc.function.name,
            status: isError ? "failed" : "completed",
            rawOutput: blocksOut,
            content: blocksOut.map((content) => ({ type: "content", content })),
          });

          const textParts = blocksOut
            .filter((b): b is { type: "text"; text: string } => b.type === "text")
            .map((b) => b.text);
          const imageParts = blocksOut.filter(
            (b): b is { type: "image"; data: string; mimeType: string } => b.type === "image",
          );

          if (imageParts.length > 0 && this.#sendImagesToModel) {
            for (const img of imageParts) {
              visionAttachments.push({
                type: "image_url",
                image_url: { url: `data:${img.mimeType};base64,${img.data}` },
              });
            }
            textParts.push(
              `[${imageParts.length} image attachment(s) returned by ${tc.function.name} and included below for visual inspection]`,
            );
          }

          session.messages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: textParts.join("\n") || (isError ? "Tool error" : "OK"),
          });
          answered.add(tc.id);
        }
        answerSkippedToolCalls();

        if (visionAttachments.length > 0 && !controller.signal.aborted) {
          session.messages.push({
            role: "user",
            content: [
              {
                type: "text",
                text: "Visual output returned by the previous tool call(s):",
              },
              ...visionAttachments,
            ],
          });
        }

        if (step === this.#maxSteps - 1) {
          stopReason = "max_turn_requests";
        }
      }
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) {
        stopReason = "cancelled";
      } else {
        const code = typeof (err as { code?: unknown })?.code === "number" ? (err as { code: number }).code : -32603;
        const message = err instanceof Error ? err.message : String(err);
        let data = (err as { data?: unknown })?.data;
        if (isRefusal(code)) session.messages = withoutNewFiles(session.messages);
        if (code === QUOTA_EXCEEDED) {
          // The RFD: the snapshot showing the spent limit goes out before the error.
          await this.#pushQuota();
          data = this.#quotaErrorData(data as QuotaExceededErrorData | undefined);
        }
        this.#emitUpdate(session.sessionId, {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "error",
          error: { code, message, ...(data !== undefined ? { data } : {}) },
        });
        return;
      }
    } finally {
      if (session.activeController === controller) {
        session.activeController = undefined;
      }
      this.#persistSessions();
    }

    this.#emitUpdate(session.sessionId, {
      sessionUpdate: "state_update",
      state: "idle",
      stopReason,
      // The same tokens as the turn's `token_usage` updates, for clients that don't read
      // those yet (ACP removed the field; clients that read both let the updates win).
      ...(turnUsage ? { usage: turnUsage } : {}),
    });
  }

  async #streamCompletion(
    session: ByokSessionState,
    openAiTools:
      | { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }[]
      | undefined,
    signal: AbortSignal,
    messageId: string,
    thoughtId: string,
  ): Promise<{
    text: string;
    toolCalls: OpenAiToolCall[];
    finishReason?: string;
    usage?: StepUsage;
  }> {
    const body: Record<string, unknown> = {
      model: session.model,
      messages: withoutGeminiFields(session.messages),
      stream: true,
      stream_options: { include_usage: true },
      ...(openAiTools ? { tools: openAiTools } : {}),
      ...(openAiTools && isOpenAiUrl(this.#baseUrl) && TOOLS_WITHOUT_REASONING.test(session.model)
        ? { reasoning_effort: "none" }
        : {}),
      ...(this.#temperature !== undefined ? { temperature: this.#temperature } : {}),
      ...(this.#maxTokens !== undefined ? { max_tokens: this.#maxTokens } : {}),
      // OpenRouter's unified reasoning setting (it maps the effort to each upstream provider).
      ...(session.effort && this.#effortsOf(session.model)?.includes(session.effort)
        ? { reasoning: { effort: session.effort } }
        : {}),
      // The other vendors cache prompts by themselves, Claude only when asked.
      ...(isOpenRouterUrl(this.#baseUrl) && /^~?anthropic\//.test(session.model) ? CLAUDE_CACHE : {}),
    };

    const response = await this.#fetch(`${this.#baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.#apiKey}`,
        ...this.#headers,
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) throw await apiError("Model API error", response);

    const contentType = response.headers.get("content-type") ?? "";

    // Handle non-streaming JSON fallback cleanly (some gateways ignore stream: true)
    if (!contentType.includes("text/event-stream") || !response.body) {
      const data = (await response.json()) as Record<string, unknown>;
      return this.#handleJsonCompletion(session.sessionId, data, messageId, thoughtId);
    }

    let text = "";
    let finishReason: string | undefined;
    let usage: StepUsage | undefined;
    const toolAcc = new Map<number, { id: string; name: string; arguments: string }>();

    const processChunk = (jsonStr: string) => {
      if (!jsonStr || jsonStr === "[DONE]") return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(jsonStr) as Record<string, unknown>;
      } catch {
        return;
      }
      const error = payloadError("Model API error", parsed);
      if (error) throw error;

      const rawUsage = parsed.usage as Record<string, unknown> | undefined;
      if (rawUsage && typeof rawUsage === "object") {
        usage = parseOpenAiUsage(rawUsage);
      }

      const choices = parsed.choices as Record<string, unknown>[] | undefined;
      if (!Array.isArray(choices) || choices.length === 0) return;
      const choice = choices[0]!;
      if (typeof choice.finish_reason === "string") {
        finishReason = choice.finish_reason;
      }

      const delta = (choice.delta ?? {}) as Record<string, unknown>;

      // Reasoning / thinking chunks (OpenRouter `reasoning`, DeepSeek/Qwen `reasoning_content`)
      const thought =
        typeof delta.reasoning === "string"
          ? delta.reasoning
          : typeof delta.reasoning_content === "string"
            ? delta.reasoning_content
            : "";
      if (thought) {
        this.#emitUpdate(session.sessionId, {
          sessionUpdate: "agent_thought_chunk",
          messageId: thoughtId,
          content: { type: "text", text: thought },
        });
      }

      if (typeof delta.content === "string" && delta.content.length > 0) {
        text += delta.content;
        this.#emitUpdate(session.sessionId, {
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text: delta.content },
        });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const item of delta.tool_calls as Record<string, unknown>[]) {
          const idx = typeof item.index === "number" ? item.index : toolAcc.size;
          const cur = toolAcc.get(idx) ?? {
            id: fallbackToolCallId(),
            name: "",
            arguments: "",
          };
          if (typeof item.id === "string" && item.id) cur.id = item.id;
          const fn = item.function as Record<string, unknown> | undefined;
          if (fn) {
            if (typeof fn.name === "string") cur.name += fn.name;
            if (typeof fn.arguments === "string") cur.arguments += fn.arguments;
          }
          toolAcc.set(idx, cur);
        }
      }
    };

    await readSseData(response.body, processChunk);

    const toolCalls: OpenAiToolCall[] = Array.from(toolAcc.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.arguments },
      }));

    return { text, toolCalls, finishReason, usage };
  }

  #handleJsonCompletion(
    sessionId: string,
    data: Record<string, unknown>,
    messageId: string,
    thoughtId: string,
  ): {
    text: string;
    toolCalls: OpenAiToolCall[];
    finishReason?: string;
    usage?: StepUsage;
  } {
    const error = payloadError("Model API error", data);
    if (error) throw error;
    const choices = (data.choices as Record<string, unknown>[] | undefined) ?? [];
    const choice = choices[0] ?? {};
    const msg = (choice.message ?? {}) as Record<string, unknown>;
    const thought =
      typeof msg.reasoning === "string"
        ? msg.reasoning
        : typeof msg.reasoning_content === "string"
          ? msg.reasoning_content
          : "";
    if (thought) {
      this.#emitUpdate(sessionId, {
        sessionUpdate: "agent_thought_chunk",
        messageId: thoughtId,
        content: { type: "text", text: thought },
      });
    }
    const text = typeof msg.content === "string" ? msg.content : "";
    if (text) {
      this.#emitUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId,
        content: { type: "text", text },
      });
    }
    const rawToolCalls = Array.isArray(msg.tool_calls) ? (msg.tool_calls as OpenAiToolCall[]) : [];
    const usage =
      data.usage && typeof data.usage === "object"
        ? parseOpenAiUsage(data.usage as Record<string, unknown>)
        : undefined;
    return {
      text,
      toolCalls: rawToolCalls.map((tc) => (tc.id ? tc : { ...tc, id: fallbackToolCallId() })),
      finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : undefined,
      usage,
    };
  }

  // ---------------------------------------------------------------------------
  // Native Anthropic Messages API (direct browser CORS)
  // ---------------------------------------------------------------------------

  async #streamAnthropicCompletion(
    session: ByokSessionState,
    tools: AcpToolDefinition[],
    signal: AbortSignal,
    messageId: string,
    thoughtId: string,
  ): Promise<{
    text: string;
    toolCalls: OpenAiToolCall[];
    finishReason?: string;
    usage?: StepUsage;
  }> {
    const { system, messages } = toAnthropicMessages(session.messages);
    const body: Record<string, unknown> = {
      model: session.model,
      // Current models always think, and that counts too. All of them can write far more.
      max_tokens: this.#maxTokens ?? 16_000,
      messages,
      stream: true,
      ...CLAUDE_CACHE,
      ...(system ? { system } : {}),
      ...(this.#temperature !== undefined ? { temperature: this.#temperature } : {}),
      ...(tools.length > 0
        ? {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description ?? "",
              input_schema: t.inputSchema ?? { type: "object", properties: {} },
            })),
          }
        : {}),
    };

    const response = await this.#fetch(`${this.#baseUrl}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.#apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
        ...this.#headers,
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) throw await apiError("Anthropic API error", response);

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream") || !response.body) {
      const data = (await response.json()) as Record<string, unknown>;
      return this.#handleAnthropicJson(session.sessionId, data, messageId, thoughtId);
    }

    let text = "";
    let finishReason: string | undefined;
    let input: ReturnType<typeof anthropicInput> = { inputTokens: 0 };
    let outputTokens = 0;
    let hasUsage = false;
    const toolAcc = new Map<number, { id: string; name: string; arguments: string }>();

    const processEvent = (jsonStr: string) => {
      if (!jsonStr || jsonStr === "[DONE]") return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(jsonStr) as Record<string, unknown>;
      } catch {
        return;
      }
      const error = payloadError("Anthropic API error", parsed);
      if (error) throw error;

      const type = String(parsed.type ?? "");
      if (type === "message_start") {
        const msgObj = parsed.message as Record<string, unknown> | undefined;
        const u = msgObj?.usage as Record<string, unknown> | undefined;
        if (u && typeof u.input_tokens === "number") {
          input = anthropicInput(u);
          hasUsage = true;
        }
      } else if (type === "content_block_start") {
        const idx = typeof parsed.index === "number" ? parsed.index : toolAcc.size;
        const cb = parsed.content_block as Record<string, unknown> | undefined;
        if (cb?.type === "tool_use") {
          toolAcc.set(idx, {
            id: typeof cb.id === "string" ? cb.id : fallbackToolCallId(),
            name: typeof cb.name === "string" ? cb.name : "",
            arguments:
              cb.input && typeof cb.input === "object" && Object.keys(cb.input as object).length > 0
                ? JSON.stringify(cb.input)
                : "",
          });
        }
      } else if (type === "content_block_delta") {
        const idx = typeof parsed.index === "number" ? parsed.index : 0;
        const delta = parsed.delta as Record<string, unknown> | undefined;
        if (!delta) return;
        if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
          text += delta.text;
          this.#emitUpdate(session.sessionId, {
            sessionUpdate: "agent_message_chunk",
            messageId,
            content: { type: "text", text: delta.text },
          });
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
          this.#emitUpdate(session.sessionId, {
            sessionUpdate: "agent_thought_chunk",
            messageId: thoughtId,
            content: { type: "text", text: delta.thinking },
          });
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const cur = toolAcc.get(idx);
          if (cur) cur.arguments += delta.partial_json;
        }
      } else if (type === "message_delta") {
        const delta = parsed.delta as Record<string, unknown> | undefined;
        if (typeof delta?.stop_reason === "string") {
          finishReason = delta.stop_reason === "max_tokens" ? "length" : delta.stop_reason;
        }
        const u = parsed.usage as Record<string, unknown> | undefined;
        if (u && typeof u.output_tokens === "number") {
          outputTokens = u.output_tokens;
          hasUsage = true;
        }
      }
    };

    await readSseData(response.body, processEvent);

    const toolCalls: OpenAiToolCall[] = Array.from(toolAcc.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.arguments || "{}" },
      }));

    return {
      text,
      toolCalls,
      finishReason,
      usage: hasUsage ? { ...input, outputTokens, totalTokens: input.inputTokens + outputTokens } : undefined,
    };
  }

  #handleAnthropicJson(
    sessionId: string,
    data: Record<string, unknown>,
    messageId: string,
    thoughtId: string,
  ): {
    text: string;
    toolCalls: OpenAiToolCall[];
    finishReason?: string;
    usage?: StepUsage;
  } {
    const error = payloadError("Anthropic API error", data);
    if (error) throw error;
    let text = "";
    const toolCalls: OpenAiToolCall[] = [];
    const content = Array.isArray(data.content) ? (data.content as Record<string, unknown>[]) : [];
    for (const block of content) {
      if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
        this.#emitUpdate(sessionId, {
          sessionUpdate: "agent_thought_chunk",
          messageId: thoughtId,
          content: { type: "text", text: block.thinking },
        });
      } else if (block.type === "text" && typeof block.text === "string" && block.text) {
        text += block.text;
        this.#emitUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text: block.text },
        });
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        toolCalls.push({
          id: typeof block.id === "string" ? block.id : fallbackToolCallId(),
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      }
    }
    const rawUsage = data.usage as Record<string, unknown> | undefined;
    const usage = rawUsage
      ? parseOpenAiUsage({ ...rawUsage, input_tokens: anthropicInput(rawUsage).inputTokens })
      : undefined;
    const sr = typeof data.stop_reason === "string" ? data.stop_reason : undefined;
    return {
      text,
      toolCalls,
      finishReason: sr === "max_tokens" ? "length" : sr,
      usage,
    };
  }

  // ---------------------------------------------------------------------------
  // Native Google Gemini API (direct browser CORS)
  // ---------------------------------------------------------------------------

  async #streamGeminiCompletion(
    session: ByokSessionState,
    tools: AcpToolDefinition[],
    signal: AbortSignal,
    messageId: string,
    thoughtId: string,
  ): Promise<{
    text: string;
    toolCalls: OpenAiToolCall[];
    finishReason?: string;
    usage?: StepUsage;
  }> {
    const { systemInstruction, contents } = toGeminiContents(session.messages);
    const generationConfig: Record<string, unknown> = {};
    if (this.#temperature !== undefined) generationConfig.temperature = this.#temperature;
    if (this.#maxTokens !== undefined) generationConfig.maxOutputTokens = this.#maxTokens;

    const body: Record<string, unknown> = {
      contents,
      ...(systemInstruction ? { systemInstruction } : {}),
      ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
      ...(tools.length > 0
        ? {
            tools: [
              {
                functionDeclarations: tools.map((t) => ({
                  name: t.name,
                  description: t.description ?? "",
                  parameters: sanitizeGeminiSchema(t.inputSchema ?? { type: "object", properties: {} }),
                })),
              },
            ],
          }
        : {}),
    };

    const modelPath = encodeURIComponent(session.model.replace(/^models\//, ""));
    const response = await this.#fetch(`${this.#baseUrl}/models/${modelPath}:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.#apiKey,
        ...this.#headers,
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) throw await apiError("Gemini API error", response);

    const contentType = response.headers.get("content-type") ?? "";
    let text = "";
    const toolCalls: OpenAiToolCall[] = [];
    let finishReason: string | undefined;
    let usage: StepUsage | undefined;

    const consumeGeminiChunk = (parsed: Record<string, unknown>) => {
      const error = payloadError("Gemini API error", parsed);
      if (error) throw error;

      const meta = parsed.usageMetadata as Record<string, unknown> | undefined;
      if (meta && typeof meta === "object") {
        const inputTokens = typeof meta.promptTokenCount === "number" ? meta.promptTokenCount : 0;
        const outputTokens = typeof meta.candidatesTokenCount === "number" ? meta.candidatesTokenCount : 0;
        const totalTokens =
          typeof meta.totalTokenCount === "number" ? meta.totalTokenCount : inputTokens + outputTokens;
        if (
          typeof meta.promptTokenCount === "number" ||
          typeof meta.candidatesTokenCount === "number" ||
          typeof meta.totalTokenCount === "number"
        ) {
          usage = { inputTokens, outputTokens, totalTokens };
        }
      }

      const candidates = parsed.candidates as Record<string, unknown>[] | undefined;
      if (!Array.isArray(candidates) || candidates.length === 0) return;
      const cand = candidates[0]!;
      if (typeof cand.finishReason === "string") {
        const fr = cand.finishReason;
        finishReason = fr === "MAX_TOKENS" ? "length" : fr === "SAFETY" ? "content_filter" : "stop";
      }
      const content = cand.content as { parts?: Record<string, unknown>[] } | undefined;
      if (!Array.isArray(content?.parts)) return;

      for (const part of content.parts) {
        if (typeof part.text === "string" && part.text) {
          if (part.thought === true) {
            this.#emitUpdate(session.sessionId, {
              sessionUpdate: "agent_thought_chunk",
              messageId: thoughtId,
              content: { type: "text", text: part.text },
            });
          } else {
            text += part.text;
            this.#emitUpdate(session.sessionId, {
              sessionUpdate: "agent_message_chunk",
              messageId,
              content: { type: "text", text: part.text },
            });
          }
        } else if (part.functionCall && typeof part.functionCall === "object") {
          const fc = part.functionCall as { name?: string; args?: unknown; id?: string };
          if (fc.name) {
            const { thoughtSignature } = part;
            const gemini = {
              ...(fc.id ? { id: fc.id } : {}),
              ...(typeof thoughtSignature === "string" ? { thoughtSignature } : {}),
            };
            toolCalls.push({
              id: fc.id || fallbackToolCallId(),
              type: "function",
              function: {
                name: fc.name,
                arguments: JSON.stringify(fc.args ?? {}),
              },
              ...(Object.keys(gemini).length > 0 ? { gemini } : {}),
            });
          }
        }
      }
    };

    if (!contentType.includes("text/event-stream") || !response.body) {
      const data = (await response.json()) as Record<string, unknown> | Record<string, unknown>[];
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) consumeGeminiChunk(item);
      return { text, toolCalls, finishReason, usage };
    }

    const processPayload = (payload: string) => {
      if (!payload || payload === "[DONE]") return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return; // non-JSON keepalive
      }
      consumeGeminiChunk(parsed);
    };

    await readSseData(response.body, processPayload);

    return { text, toolCalls, finishReason, usage };
  }
}

export interface ByokAcpTransport extends AcpTransport {
  /** Direct handle to the underlying `ByokAcpAgent` (e.g. for `setApiKey()`, `getSessionHistory()`). */
  readonly agent: ByokAcpAgent;
}

/**
 * Convenience factory that instantiates a `ByokAcpAgent` wired to an in-memory transport pair
 * and returns the client-side `AcpTransport` ready for `new AcpClient(transport)`.
 */
export function createByokTransport(options: ByokAcpAgentOptions): ByokAcpTransport {
  const [clientTransport, agentTransport] = createMemoryTransportPair();
  const agent = new ByokAcpAgent(options);
  const detach = agent.attach(agentTransport);
  const origClose = clientTransport.close.bind(clientTransport);

  return {
    send: clientTransport.send,
    onMessage: clientTransport.onMessage,
    onClose: clientTransport.onClose,
    close() {
      // The agent belongs to this connection: without it nobody could see or stop a running turn.
      agent.cancelTurns();
      detach();
      origClose();
    },
    agent,
  };
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

/**
 * A long list (OpenRouter has hundreds) grouped by the vendor prefix of the ids
 * (`anthropic/claude-…` under "anthropic"), groups sorted by name, models in the API's order.
 */
function groupModelChoices(
  choices: SessionConfigSelectOption[],
): SessionConfigSelectOption[] | SessionConfigSelectGroup[] {
  // OpenRouter's "latest" aliases (`~google/gemini-…-latest`) go with their vendor.
  const vendorOf = (id: string) => {
    const bare = id.replace(/^~/, "");
    const slash = bare.indexOf("/");
    return slash > 0 ? bare.slice(0, slash) : "";
  };
  if (choices.length <= GROUP_MODELS_ABOVE || !choices.some((c) => vendorOf(c.value))) {
    return choices;
  }
  const groups = new Map<string, SessionConfigSelectOption[]>();
  for (const choice of choices) {
    const vendor = vendorOf(choice.value);
    let group = groups.get(vendor);
    if (!group) groups.set(vendor, (group = []));
    group.push(choice);
  }
  return (
    [...groups.entries()]
      .sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)))
      // Models without a vendor prefix get a group id no vendor can have (ids have no "/" there).
      .map(([vendor, options]) => ({ groupId: vendor || "/", name: vendor || "Other", options }))
  );
}

function resolveSessionSystemPrompt(
  defaultPrompt: string | undefined,
  requested: SystemPrompt | null | undefined,
): string | undefined {
  if (requested == null) return defaultPrompt;
  if (typeof requested !== "object" || !Array.isArray(requested.content)) {
    throw Object.assign(new Error("Invalid systemPrompt: expected { mode, content }"), {
      code: -32602,
    });
  }
  if (requested.mode !== "append" && requested.mode !== "override") {
    throw Object.assign(new Error(`Unsupported systemPrompt mode: "${String(requested.mode)}"`), {
      code: -32602,
    });
  }
  if (requested.content.length === 0) {
    throw Object.assign(new Error("systemPrompt.content must not be empty"), { code: -32602 });
  }
  const textParts: string[] = [];
  for (const block of requested.content) {
    if (!block || typeof block !== "object" || block.type !== "text" || typeof block.text !== "string") {
      throw Object.assign(new Error("systemPrompt.content only supports text content blocks"), {
        code: -32602,
      });
    }
    textParts.push(block.text);
  }
  const combined = textParts.join("\n\n");
  if (requested.mode === "override") return combined;
  return defaultPrompt ? `${defaultPrompt}\n\n${combined}` : combined;
}

function openAiContentToContentBlocks(content: string | ChatMessageContentPart[] | null): ContentBlock[] {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks: ContentBlock[] = [];
  for (const part of content) {
    if (part.type === "text") {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image_url") {
      const parsed = parseDataUrl(part.image_url.url);
      if (parsed) {
        blocks.push({ type: "image", data: parsed.data, mimeType: parsed.mimeType });
      }
    } else if (part.type === "file") {
      const parsed = parseDataUrl(part.file.file_data);
      if (parsed) {
        const uri = `attachment:///${encodeURIComponent(part.file.filename)}`;
        blocks.push({ type: "resource", resource: { uri, mimeType: parsed.mimeType, blob: parsed.data } });
      }
    }
  }
  return blocks;
}

/** An embedded PDF: every provider takes those as a file. */
function resourcePdf(b: ContentBlock): Extract<ChatMessageContentPart, { type: "file" }> | null {
  if (b.type !== "resource" || !("blob" in b.resource)) return null;
  const { uri, mimeType } = b.resource;
  if (mimeType?.split(";")[0]!.trim().toLowerCase() !== "application/pdf") return null;
  const data = b.resource.blob.replace(/\s+/g, "");
  return data
    ? { type: "file", file: { filename: pdfName(uri), file_data: `data:application/pdf;base64,${data}` } }
    : null;
}

/** The file name in a URI; OpenAI wants one that ends in `.pdf`. */
function pdfName(uri: string): string {
  const last = /^data:/i.test(uri) ? "" : uri.split(/[?#]/)[0]!.split("/").pop()!;
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    // not encoded
  }
  return /\.pdf$/i.test(name) ? name : `${name || "document"}.pdf`;
}

/**
 * The history without the files the model has not answered to: when it refuses one, it would refuse every later
 * message too. Only their names stay.
 */
function withoutNewFiles(messages: OpenAiChatMessage[]): OpenAiChatMessage[] {
  const answered = messages.map((message) => message.role).lastIndexOf("assistant");
  return messages.map((message, i) => {
    const { content } = message;
    if (i <= answered || !Array.isArray(content) || !content.some((part) => part.type === "file")) return message;
    const parts = content.map((part): ChatMessageContentPart =>
      part.type === "file" ? { type: "text", text: `[File ${part.file.filename}: the model did not take it]` } : part,
    );
    // Text alone goes as a string, as in `contentBlocksToOpenAiContent`.
    const texts = parts.flatMap((part) => (part.type === "text" ? [part.text] : []));
    return { ...message, content: texts.length === parts.length ? texts.join("\n") : parts };
  });
}

/** Whether an error means that the request itself was refused, not the key, the credit or the moment. */
function isRefusal(code: number): boolean {
  return [400, 404, 413, 415, 422].includes(-32000 - code);
}

/** An embedded image resource (`blob` with an `image/*` type): sent to the model as an image. */
function resourceImage(b: ContentBlock): { data: string; mimeType: string } | null {
  if (b.type !== "resource" || !("blob" in b.resource)) return null;
  const mimeType = b.resource.mimeType ?? "";
  return mimeType.startsWith("image/") ? { data: b.resource.blob, mimeType } : null;
}

function contentBlocksToOpenAiContent(blocks: ContentBlock[]): string | ChatMessageContentPart[] {
  const hasMedia = blocks.some((b) => b.type === "image" || resourceImage(b) || resourcePdf(b));
  const blockToText = (b: ContentBlock): string => {
    if (b.type === "text") return b.text;
    if (b.type === "resource_link") return `[${b.name}](${b.uri})`;
    if (b.type === "resource") {
      const r = b.resource;
      const head = `[Resource ${r.uri}${r.mimeType ? ` (${r.mimeType})` : ""}]`;
      // Bytes other than images and PDFs can't go to a chat model: the model at least learns they exist.
      return "text" in r ? `${head}\n${r.text}` : `${head}\n(binary content, not readable here)`;
    }
    return "";
  };
  if (!hasMedia) {
    return blocks.map(blockToText).filter(Boolean).join("\n");
  }
  const parts: ChatMessageContentPart[] = [];
  for (const b of blocks) {
    const img = b.type === "image" ? b : resourceImage(b);
    const pdf = resourcePdf(b);
    if (pdf) {
      parts.push(pdf);
    } else if (img) {
      parts.push({
        type: "image_url",
        image_url: { url: `data:${img.mimeType};base64,${img.data}` },
      });
    } else {
      const text = blockToText(b);
      if (text) parts.push({ type: "text", text });
    }
  }
  return parts;
}

/** Reads `data:` lines from an SSE response stream, cancelling the stream on early exit. */
async function readSseData(body: ReadableStream<Uint8Array>, onData: (payload: string) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nlIdx: number;
      while ((nlIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (line.startsWith("data:")) {
          onData(line.slice(5).trim());
        }
      }
    }
    finished = true;
    buffer += decoder.decode();
    if (buffer.trim().startsWith("data:")) {
      onData(buffer.trim().slice(5).trim());
    }
  } finally {
    if (!finished) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * The error in a response with status 200 (the provider failed after it had sent the headers): an
 * `error` in the body or stream event, which OpenRouter also puts into the choice, with
 * `finish_reason: "error"`, or Anthropic's `error` event. Its codes are those of `apiError`.
 */
function payloadError(label: string, payload: Record<string, unknown>): Error | undefined {
  const choice = Array.isArray(payload.choices)
    ? (payload.choices[0] as Record<string, unknown> | undefined)
    : undefined;
  const error = payload.error || choice?.error;
  if (!error && payload.type !== "error" && choice?.finish_reason !== "error") return undefined;
  const fields = (error && typeof error === "object" ? error : { message: error }) as Record<string, unknown>;
  const { code, message } = fields;
  const kind = code ?? fields.type;
  const detail = typeof message === "string" && message ? message : error ? JSON.stringify(error) : "no details given";
  const text = `${label}${kind != null ? ` (${String(kind)})` : ""}: ${detail.slice(0, 600)}`;
  const isStatus = typeof code === "number" && code >= 400 && code < 600;
  return isStatus ? statusError(text, code, { error }) : new Error(text);
}

let toolCallCounter = 0;

/**
 * The id of a tool call its provider sent without one. Clients key tool calls by it, so it must not
 * repeat in a later model call. Without dashes it stays below the 40 characters OpenAI allows.
 */
function fallbackToolCallId(): string {
  return typeof globalThis.crypto?.randomUUID === "function"
    ? `call_${globalThis.crypto.randomUUID().replaceAll("-", "")}`
    : `call_${Date.now()}_${toolCallCounter++}`;
}

/**
 * OpenAI models that reason by default and can call tools over Chat Completions, but only with
 * reasoning off. (Newer ones, such as GPT-6.2 Sol, do that over the Responses API only.)
 * https://developers.openai.com/api/docs/guides/migrate-to-responses
 */
const TOOLS_WITHOUT_REASONING = /^gpt-(5\.5|5\.6-(luna|terra|sol)|6-(luna|sol))(-\d{4}-\d\d-\d\d)?$/;

/**
 * Claude's automatic prompt caching: every step of a tool loop sends the instructions, tools and
 * messages so far again. Reading them from the cache costs a tenth, writing them a quarter more.
 */
const CLAUDE_CACHE = { cache_control: { type: "ephemeral" } } as const;

/** Anthropic counts cached input apart from `input_tokens`; in ACP it is part of `inputTokens`. */
function anthropicInput(
  raw: Record<string, unknown>,
): Pick<Usage, "cachedReadTokens" | "cachedWriteTokens"> & { inputTokens: number } {
  const count = (v: unknown) => (typeof v === "number" && v > 0 ? v : 0);
  const cachedReadTokens = count(raw.cache_read_input_tokens);
  const cachedWriteTokens = count(raw.cache_creation_input_tokens);
  return {
    inputTokens: count(raw.input_tokens) + cachedReadTokens + cachedWriteTokens,
    ...(cachedReadTokens ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens ? { cachedWriteTokens } : {}),
  };
}

/** A model call's usage, plus the cost the API reported for it (OpenRouter's `usage.cost`, USD). */
type StepUsage = Usage & { inputTokens: number; outputTokens: number; costUsd?: number };

/** Adds a model call to a session's running total and to its model's part of it. */
function addToTotals(totals: CumulativeUsage | undefined, call: Usage, model: string): CumulativeUsage {
  const models = [...(totals?.models ?? [])];
  const at = models.findIndex((m) => m.model === model);
  const entry = { model, usage: addUsage(at >= 0 ? models[at]!.usage : null, call) };
  if (at >= 0) models[at] = entry;
  else models.push(entry);
  return { ...addUsage(totals, call), models };
}

/** Sums of many small floats: 12 significant digits are plenty for a cost and hide float noise. */
function roundCost(amount: number): number {
  return Number(amount.toPrecision(12));
}

function parseOpenAiUsage(raw: Record<string, unknown>): StepUsage | undefined {
  const inputRaw =
    typeof raw.prompt_tokens === "number"
      ? raw.prompt_tokens
      : typeof raw.input_tokens === "number"
        ? raw.input_tokens
        : undefined;
  const outputRaw =
    typeof raw.completion_tokens === "number"
      ? raw.completion_tokens
      : typeof raw.output_tokens === "number"
        ? raw.output_tokens
        : undefined;
  const totalRaw = typeof raw.total_tokens === "number" ? raw.total_tokens : undefined;
  if (inputRaw === undefined && outputRaw === undefined && totalRaw === undefined) {
    return undefined;
  }
  const inputTokens = inputRaw ?? 0;
  const outputTokens = outputRaw ?? 0;
  const totalTokens = totalRaw ?? inputTokens + outputTokens;
  const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const details = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
  const prompt = details(raw.prompt_tokens_details);
  const completion = details(raw.completion_tokens_details);
  // OpenAI's detail fields (OpenRouter passes them on); OpenRouter adds `cost` and `cache_write_tokens`.
  const thoughtTokens = count(completion.reasoning_tokens);
  const cachedReadTokens = count(prompt.cached_tokens);
  const cachedWriteTokens = count(prompt.cache_write_tokens);
  const costUsd = count(raw.cost);
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function mapFinishReason(reason?: string): StopReason {
  if (reason === "length") return "max_tokens";
  if (reason === "content_filter") return "refusal";
  return "end_turn";
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
    typeof err === "object" &&
    ((err as { name?: string }).name === "AbortError" ||
      String((err as { message?: string }).message ?? "").includes("aborted")),
  );
}

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const m = /^data:([^;]+);base64,(.+)$/.exec(url);
  return m ? { mimeType: m[1]!, data: m[2]! } : null;
}

function toAnthropicMessages(history: OpenAiChatMessage[]): {
  system: string;
  messages: { role: "user" | "assistant"; content: unknown[] }[];
} {
  const systemParts: string[] = [];
  const messages: { role: "user" | "assistant"; content: unknown[] }[] = [];

  const pushMsg = (role: "user" | "assistant", blocks: unknown[]) => {
    if (blocks.length === 0) return;
    const prev = messages[messages.length - 1];
    // Anthropic requires alternating user/assistant messages; merge consecutive same-role turns cleanly.
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  for (const m of history) {
    if (m.role === "system") {
      if (typeof m.content === "string" && m.content) systemParts.push(m.content);
      continue;
    }
    if (m.role === "user") {
      const blocks: unknown[] = [];
      if (typeof m.content === "string") {
        blocks.push({ type: "text", text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p.type === "text") {
            blocks.push({ type: "text", text: p.text });
          } else if (p.type === "image_url") {
            const parsed = parseDataUrl(p.image_url.url);
            if (parsed) {
              blocks.push({
                type: "image",
                source: { type: "base64", media_type: parsed.mimeType, data: parsed.data },
              });
            }
          } else if (p.type === "file") {
            const parsed = parseDataUrl(p.file.file_data);
            if (parsed) {
              blocks.push({
                type: "document",
                source: { type: "base64", media_type: parsed.mimeType, data: parsed.data },
                title: p.file.filename,
              });
            }
          }
        }
      }
      pushMsg("user", blocks);
      continue;
    }
    if (m.role === "assistant") {
      const blocks: unknown[] = [];
      if (typeof m.content === "string" && m.content) {
        blocks.push({ type: "text", text: m.content });
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          let input: Record<string, unknown>;
          try {
            input = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
          } catch {
            input = {};
          }
          blocks.push({ type: "tool_use", id: tc.id, name: tc.function.name, input });
        }
      }
      pushMsg("assistant", blocks);
      continue;
    }
    if (m.role === "tool") {
      pushMsg("user", [
        {
          type: "tool_result",
          tool_use_id: m.tool_call_id ?? "",
          content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
        },
      ]);
    }
  }

  return { system: systemParts.join("\n\n"), messages };
}

/** The history of a session that ran on Gemini before, for an API that knows only its own fields. */
function withoutGeminiFields(history: OpenAiChatMessage[]): OpenAiChatMessage[] {
  if (!history.some((m) => m.tool_calls?.some((tc) => tc.gemini))) return history;
  return history.map((m) =>
    m.tool_calls ? { ...m, tool_calls: m.tool_calls.map(({ gemini: _, ...call }) => call) } : m,
  );
}

function toGeminiContents(history: OpenAiChatMessage[]): {
  systemInstruction?: { parts: { text: string }[] };
  contents: { role: "user" | "model"; parts: unknown[] }[];
} {
  const systemParts: string[] = [];
  const contents: { role: "user" | "model"; parts: unknown[] }[] = [];
  const toolCallById = new Map<string, OpenAiToolCall>();

  const pushContent = (role: "user" | "model", parts: unknown[]) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts: [...parts] });
    }
  };

  for (const m of history) {
    if (m.role === "system") {
      if (typeof m.content === "string" && m.content) systemParts.push(m.content);
      continue;
    }
    if (m.role === "user") {
      const parts: unknown[] = [];
      if (typeof m.content === "string") {
        parts.push({ text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p.type === "text") {
            parts.push({ text: p.text });
          } else if (p.type === "image_url") {
            const parsed = parseDataUrl(p.image_url.url);
            if (parsed) {
              parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.data } });
            }
          } else if (p.type === "file") {
            const parsed = parseDataUrl(p.file.file_data);
            if (parsed) parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.data } });
          }
        }
      }
      pushContent("user", parts);
      continue;
    }
    if (m.role === "assistant") {
      const parts: unknown[] = [];
      if (typeof m.content === "string" && m.content) {
        parts.push({ text: m.content });
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          toolCallById.set(tc.id, tc);
          let args: Record<string, unknown>;
          try {
            args = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
          } catch {
            args = {};
          }
          // Gemini 3 and later refuse a call that comes back without its thought signature.
          const { id, thoughtSignature } = tc.gemini ?? {};
          parts.push({
            functionCall: { ...(id ? { id } : {}), name: tc.function.name, args },
            ...(thoughtSignature ? { thoughtSignature } : {}),
          });
        }
      }
      pushContent("model", parts);
      continue;
    }
    if (m.role === "tool") {
      const call = m.tool_call_id ? toolCallById.get(m.tool_call_id) : undefined;
      pushContent("user", [
        {
          functionResponse: {
            ...(call?.gemini?.id ? { id: call.gemini.id } : {}),
            name: call?.function.name ?? "tool",
            response: { result: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "") },
          },
        },
      ]);
    }
  }

  return {
    ...(systemParts.length > 0 ? { systemInstruction: { parts: [{ text: systemParts.join("\n\n") }] } } : {}),
    contents,
  };
}

function sanitizeGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "additionalProperties" || k === "$schema" || k === "$id") continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = sanitizeGeminiSchema(v as Record<string, unknown>);
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? sanitizeGeminiSchema(item as Record<string, unknown>)
          : item,
      );
    } else {
      out[k] = v;
    }
  }
  return out;
}
