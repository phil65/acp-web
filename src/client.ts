/// <reference lib="esnext.disposable" preserve="true" />
import {
  AcpError,
  PROTOCOL_VERSION,
  type AcpTransport,
  type AgentCapabilities,
  type ClientCapabilities,
  type CloseSessionResponse,
  type ContentBlock,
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
  type McpServer,
  type McpServerAcp,
  type MessageMcpResponse,
  type Meta,
  type NewSessionResponse,
  type PermissionOption,
  type PromptResponse,
  type ReplayFrom,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionResponse,
  type SessionUpdate,
  type SessionUpdateNotification,
  type SetSessionConfigOptionResponse,
  type StopReason,
  type SystemPrompt,
  type ToolCallStatus,
  type ToolKind,
  type Usage,
} from "./protocol.js";
import { wrapV1CompatTransport } from "./v1-compat.js";
import { VERSION } from "./version.js";

export interface AcpClientOptions {
  clientInfo?: Implementation;
  capabilities?: ClientCapabilities;
  protocolVersion?: number;
  /**
   * Answers the agent's `session/request_permission` requests (e.g. before it runs a shell command
   * or edits a file). Without a handler every request is **rejected**: pass a handler that asks the
   * user, or `approveAllPermissions` to auto-approve explicitly.
   */
  onPermissionRequest?: (
    params: RequestPermissionRequest,
  ) => Promise<RequestPermissionResponse> | RequestPermissionResponse;
  /**
   * Client-side MCP servers exposed to the agent over ACP (`type: "acp"` / `mcp/message`).
   * Each entry gets a unique `serverId` per `AcpClient` and is automatically appended to
   * `session/new` and `session/resume` when the agent advertises `capabilities.session.mcp.acp`.
   */
  mcpServers?: Record<string, McpHandlerLike>;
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
  configOptions?: InitialSessionConfigOption[];
  _meta?: Meta | null;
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
  configOptions?: InitialSessionConfigOption[];
  _meta?: Meta | null;
}

export interface PromptOptions {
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
export async function approveAllPermissions(
  params: RequestPermissionRequest,
): Promise<RequestPermissionResponse> {
  return selectPermissionOption(params, ["allow_once", "allow_always"]);
}

/**
 * `onPermissionRequest` handler that rejects every request (`reject_once`, else `reject_always`,
 * else cancels). This is `AcpClient`'s default when no handler is given.
 */
export async function rejectAllPermissions(
  params: RequestPermissionRequest,
): Promise<RequestPermissionResponse> {
  return selectPermissionOption(params, ["reject_once", "reject_always"]);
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
}

export interface PromptTurnSummary {
  messageId: string;
  stopReason: StopReason;
  text: string;
  thoughts: string;
  toolCalls: CollectedToolCall[];
  images: { data: string; mimeType: string }[];
  usage?: Usage;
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
  readonly #onPermissionRequest?: (
    params: RequestPermissionRequest,
  ) => Promise<RequestPermissionResponse> | RequestPermissionResponse;
  readonly #mcpServersById = new Map<string, { name: string; handler: McpHandlerLike }>();
  readonly #mcpServerDefs: McpServerAcp[] = [];

  #initializeResponse?: InitializeResponse;
  #nextId = 1;
  #disposed = false;
  readonly #pending = new Map<
    string | number,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();
  readonly #activeTurnRejecters = new Set<(err: Error) => void>();
  readonly #updateListeners = new Set<(notification: SessionUpdateNotification) => void>();
  readonly #unsubMessage: () => void;
  readonly #unsubClose?: () => void;

  constructor(transport: AcpTransport, options: AcpClientOptions = {}) {
    this.#transport = wrapV1CompatTransport(transport);
    this.#clientInfo = options.clientInfo ?? { name: "acp-web", version: VERSION };
    this.#clientCapabilities = options.capabilities ?? {};
    this.#protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
    this.#onPermissionRequest = options.onPermissionRequest;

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
      const err = new AcpError(
        -32000,
        reason instanceof Error
          ? reason.message
          : typeof reason === "string" && reason
            ? reason
            : "ACP transport closed",
      );
      this.#rejectAllPending(err);
    });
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

  #rejectAllPending(err: Error): void {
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

  async #handleIncoming(msg: JsonRpcMessage): Promise<void> {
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
      if (notifMsg.method === "session/update" && notifMsg.params && typeof notifMsg.params === "object") {
        const notif = notifMsg.params as SessionUpdateNotification;
        for (const listener of this.#updateListeners) {
          listener(notif);
        }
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
          err instanceof AcpError
            ? err
            : new AcpError(-32603, err instanceof Error ? err.message : String(err));
        await this.#transport.send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: acpErr.code, message: acpErr.message, data: acpErr.data },
        });
      }
    }
  }

  async #handleServerRequest(req: JsonRpcRequest): Promise<unknown> {
    const params = (req.params ?? {}) as Record<string, unknown>;
    if (req.method === "session/request_permission") {
      return await (this.#onPermissionRequest ?? rejectAllPermissions)(
        params as unknown as RequestPermissionRequest,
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
      const resp = await entry.handler.handleRequest({
        jsonrpc: "2.0",
        id: requestId,
        method,
        ...(innerParams !== undefined ? { params: innerParams } : {}),
      });
      if (!resp) {
        throw new AcpError(
          -32603,
          `Client MCP server "${entry.name}" returned no response for request "${method}"`,
        );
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
    if (this.#disposed) {
      throw new AcpError(-32000, "AcpClient has been disposed");
    }
    if (this.#transport.ready) {
      await this.#transport.ready;
    }
    const id = this.#nextId++;
    const msg: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      Promise.resolve(this.#transport.send(msg)).catch((err) => {
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (this.#disposed) return;
    if (this.#transport.ready) {
      await this.#transport.ready;
    }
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
    if (prompt && prompt.mode !== "append" && !(caps.mode as Record<string, unknown> | null | undefined)?.[prompt.mode]) {
      throw new AcpError(-32602, `The agent does not support system prompt mode "${prompt.mode}"`);
    }
    return prompt;
  }

  /** Performs the ACP v2 `initialize` handshake and caches the agent's response/capabilities. */
  async initialize(): Promise<InitializeResponse> {
    const res = await this.request<InitializeResponse>("initialize", {
      protocolVersion: this.#protocolVersion,
      info: this.#clientInfo,
      capabilities: this.#clientCapabilities,
    });
    this.#initializeResponse = res;
    return res;
  }

  /** Creates a new ACP session. */
  async newSession(options: NewSessionOptions = {}): Promise<NewSessionResponse> {
    const cwd = options.cwd ?? "/";
    if (!isAbsolutePath(cwd)) {
      return Promise.reject(new AcpError(-32602, `Session cwd must be an absolute path: "${cwd}"`));
    }
    const mcpServers = this.#buildMcpServers(options.mcpServers);
    const systemPrompt = this.#buildSystemPrompt(options.systemPrompt);
    return this.request<NewSessionResponse>("session/new", {
      cwd,
      mcpServers,
      ...(options.additionalDirectories !== undefined
        ? { additionalDirectories: options.additionalDirectories }
        : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(options.configOptions !== undefined ? { configOptions: options.configOptions } : {}),
      ...(options._meta !== undefined ? { _meta: options._meta } : {}),
    });
  }

  /** Resumes an existing ACP session (`session/resume`). */
  async resumeSession(options: ResumeSessionOptions): Promise<ResumeSessionResponse> {
    const cwd = options.cwd ?? "/";
    if (!isAbsolutePath(cwd)) {
      return Promise.reject(new AcpError(-32602, `Session cwd must be an absolute path: "${cwd}"`));
    }
    const mcpServers = this.#buildMcpServers(options.mcpServers);
    const systemPrompt = this.#buildSystemPrompt(options.systemPrompt);
    return this.request<ResumeSessionResponse>("session/resume", {
      sessionId: options.sessionId,
      cwd,
      mcpServers,
      ...(options.additionalDirectories !== undefined
        ? { additionalDirectories: options.additionalDirectories }
        : {}),
      ...(options.replayFrom !== undefined ? { replayFrom: options.replayFrom } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(options.configOptions !== undefined ? { configOptions: options.configOptions } : {}),
      ...(options._meta !== undefined ? { _meta: options._meta } : {}),
    });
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
      ...(typeof value === "boolean"
        ? { type: "boolean" as const, value }
        : { type: "id" as const, value }),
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
   * Sends a prompt turn to `sessionId`, streams updates to listeners (plus optional per-call `onUpdate`),
   * and resolves once the agent reports `state_update: { state: "idle" }` with the aggregated assistant
   * text, thoughts, tool calls, images, usage, stop reason, and user `messageId`.
   * Rejects with `AcpError` if the prompt request fails, the turn ends with `stopReason: "error"`,
   * or the transport closes mid-turn.
   */
  async prompt(
    sessionId: string,
    content: string | ContentBlock[],
    options: PromptOptions = {},
  ): Promise<PromptTurnSummary> {
    const blocks: ContentBlock[] =
      typeof content === "string" ? [{ type: "text", text: content }] : content;

    let text = "";
    let thoughts = "";
    const chunkedMessages = new Set<string>();
    const chunkedThoughts = new Set<string>();
    const messageImages: { data: string; mimeType: string }[] = [];
    const toolMap = new Map<string, CollectedToolCall>();

    let resolveIdle!: (update: IdleStateUpdate) => void;
    let rejectIdle!: (err: Error) => void;
    let idleSettled = false;

    const idlePromise = new Promise<IdleStateUpdate>((resolve, reject) => {
      resolveIdle = (update) => {
        if (idleSettled) return;
        idleSettled = true;
        resolve(update);
      };
      rejectIdle = (err) => {
        if (idleSettled) return;
        idleSettled = true;
        reject(err);
      };
    });
    // Prevent unhandled rejection if `session/prompt` itself rejects before `idlePromise` is awaited.
    idlePromise.catch(() => {});

    this.#activeTurnRejecters.add(rejectIdle);

    const unsub = this.onUpdate((notif) => {
      if (notif.sessionId !== sessionId) return;
      const u = notif.update;
      options.onUpdate?.(u);
      switch (u.sessionUpdate) {
        case "agent_message_chunk":
          chunkedMessages.add(u.messageId);
          if (u.content.type === "text") text += u.content.text;
          else if (u.content.type === "image") {
            messageImages.push({ data: u.content.data, mimeType: u.content.mimeType });
          }
          break;
        case "agent_message":
          if (!chunkedMessages.has(u.messageId) && Array.isArray(u.content)) {
            for (const block of u.content) {
              if (block.type === "text") text += block.text;
              else if (block.type === "image") {
                messageImages.push({ data: block.data, mimeType: block.mimeType });
              }
            }
          }
          break;
        case "agent_thought_chunk":
          chunkedThoughts.add(u.messageId);
          if (u.content.type === "text") thoughts += u.content.text;
          break;
        case "agent_thought":
          if (!chunkedThoughts.has(u.messageId) && Array.isArray(u.content)) {
            for (const block of u.content) {
              if (block.type === "text") thoughts += block.text;
            }
          }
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
            if (Array.isArray(u.content)) {
              for (const item of u.content) {
                if (item.type === "content") replaced.push(item.content);
              }
            }
            existing.content = replaced;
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
          }
          toolMap.set(u.toolCallId, existing);
          break;
        }
        case "state_update":
          if (u.state === "idle") {
            resolveIdle(u);
          }
          break;
      }
    });

    try {
      const promptRes = await this.request<PromptResponse>("session/prompt", {
        sessionId,
        prompt: blocks,
        ...(options.idempotencyKey !== undefined
          ? { idempotencyKey: options.idempotencyKey }
          : {}),
        ...(options._meta !== undefined ? { _meta: options._meta } : {}),
      });

      const idle = await idlePromise;
      const stopReason: StopReason = idle.stopReason ?? "end_turn";

      if (stopReason === "error") {
        throw new AcpError(
          idle.error?.code ?? -32603,
          idle.error?.message ?? "Prompt turn failed",
          idle.error?.data,
        );
      }

      const toolCalls = Array.from(toolMap.values());
      const images: { data: string; mimeType: string }[] = [...messageImages];
      for (const tc of toolCalls) {
        for (const block of tc.content) {
          if (block.type === "image") {
            images.push({ data: block.data, mimeType: block.mimeType });
          }
        }
      }

      return {
        messageId: promptRes?.messageId ?? "",
        stopReason,
        text,
        thoughts,
        toolCalls,
        images,
        ...(idle.usage ? { usage: idle.usage } : {}),
      };
    } finally {
      unsub();
      this.#activeTurnRejecters.delete(rejectIdle);
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubMessage();
    this.#unsubClose?.();
    this.#updateListeners.clear();
    this.#rejectAllPending(new AcpError(-32000, "AcpClient disposed"));
    this.#transport.close();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}
