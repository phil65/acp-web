/// <reference lib="esnext.disposable" preserve="true" />
import {
  AcpError,
  type AcpTransport,
  type ConfigOption,
  type ContentBlock,
  type ImplementationInfo,
  type InitializeResult,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ListSessionsResult,
  type McpHandlerLike,
  type NewSessionParams,
  type NewSessionResult,
  type PromptResult,
  type SessionUpdate,
  type SessionUpdateNotification,
  type StopReason,
  type UsageInfo,
} from "./protocol.js";
import { VERSION } from "./version.js";

export interface AcpClientOptions {
  clientInfo?: ImplementationInfo;
  protocolVersion?: number;
  /**
   * Answers the agent's `session/request_permission` requests (e.g. before it runs a shell command
   * or edits a file). Without a handler every request is **rejected**: pass a handler that asks the
   * user, or `approveAllPermissions` to auto-approve explicitly.
   */
  onPermissionRequest?: (params: Record<string, unknown>) => Promise<unknown>;
  /** Optional client-side MCP servers exposed to ACP v2 agents via `mcp/message`. */
  mcpHandlers?: Record<string, McpHandlerLike>;
}

type PermissionOption = { optionId?: string; kind?: string };

function selectPermissionOption(params: Record<string, unknown>, kinds: readonly string[]): unknown {
  const options = Array.isArray(params.options) ? (params.options as PermissionOption[]) : [];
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
export async function approveAllPermissions(params: Record<string, unknown>): Promise<unknown> {
  return selectPermissionOption(params, ["allow_once", "allow_always"]);
}

/**
 * `onPermissionRequest` handler that rejects every request (`reject_once`, else `reject_always`,
 * else cancels). This is `AcpClient`'s default when no handler is given.
 */
export async function rejectAllPermissions(params: Record<string, unknown>): Promise<unknown> {
  return selectPermissionOption(params, ["reject_once", "reject_always"]);
}

export interface CollectedToolCall {
  toolCallId: string;
  title: string;
  status: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content: ContentBlock[];
}

export interface PromptTurnSummary {
  stopReason: StopReason;
  text: string;
  thoughts: string;
  toolCalls: CollectedToolCall[];
  images: { data: string; mimeType: string }[];
  usage?: UsageInfo;
}

/**
 * Unified, transport-agnostic ACP Client for browsers, Web Workers, Node.js, and Bun.
 *
 * Works identically against:
 * - `createByokTransport(...)` (in-browser BYOK OpenRouter / OpenAI-compatible agent shim)
 * - `createWebSocketTransport("ws://localhost:4174")` (local stdio ACP agents via `acp-web bridge`)
 * - `createHttpSseTransport("https://.../api/acp")` (remote ACP Streamable HTTP servers)
 */
export class AcpClient {
  readonly #transport: AcpTransport;
  readonly #clientInfo: ImplementationInfo;
  readonly #protocolVersion: number;
  readonly #onPermissionRequest?: (params: Record<string, unknown>) => Promise<unknown>;
  readonly #mcpHandlers: Record<string, McpHandlerLike>;

  #nextId = 1;
  #disposed = false;
  readonly #pending = new Map<
    string | number,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();
  readonly #updateListeners = new Set<(notification: SessionUpdateNotification) => void>();
  readonly #unsubMessage: () => void;
  readonly #unsubClose?: () => void;

  constructor(transport: AcpTransport, options: AcpClientOptions = {}) {
    this.#transport = transport;
    this.#clientInfo = options.clientInfo ?? { name: "acp-web", version: VERSION };
    this.#protocolVersion = options.protocolVersion ?? 1;
    this.#onPermissionRequest = options.onPermissionRequest;
    this.#mcpHandlers = options.mcpHandlers ?? {};

    this.#unsubMessage = transport.onMessage((msg) => {
      // A reply that cannot be sent (transport closed meanwhile) must not become an unhandled rejection.
      this.#handleIncoming(msg).catch(() => {});
    });
    this.#unsubClose = transport.onClose?.((reason) => {
      const err = new AcpError(
        -32000,
        reason instanceof Error
          ? reason.message
          : typeof reason === "string" && reason
            ? reason
            : "ACP transport closed",
      );
      for (const { reject } of this.#pending.values()) reject(err);
      this.#pending.clear();
    });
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

    // 2. Notification from agent (e.g. `session/update`)
    if ("method" in msg && !("id" in msg)) {
      if (msg.method === "session/update" && msg.params && typeof msg.params === "object") {
        const notif = msg.params as SessionUpdateNotification;
        for (const listener of this.#updateListeners) {
          listener(notif);
        }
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
      return await (this.#onPermissionRequest ?? rejectAllPermissions)(params);
    }

    if (req.method === "mcp/message") {
      const serverId = typeof params.serverId === "string" ? params.serverId : "";
      const handler = this.#mcpHandlers[serverId];
      if (!handler) {
        throw new AcpError(-32601, `Unknown client MCP server "${serverId}"`);
      }
      const inner = params.message as {
        jsonrpc: "2.0";
        id?: string | number | null;
        method: string;
        params?: Record<string, unknown>;
      };
      return await handler.handleRequest(inner);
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

  /** Performs the ACP `initialize` handshake. */
  initialize(): Promise<InitializeResult> {
    return this.request<InitializeResult>("initialize", {
      protocolVersion: this.#protocolVersion,
      clientInfo: this.#clientInfo,
      clientCapabilities: {
        ...(Object.keys(this.#mcpHandlers).length > 0 ? { mcpOverAcp: true } : {}),
      },
    });
  }

  /** Creates a new ACP session. */
  newSession(params: NewSessionParams = {}): Promise<NewSessionResult> {
    return this.request<NewSessionResult>("session/new", {
      cwd: params.cwd ?? "/",
      mcpServers: params.mcpServers ?? [],
      ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
      ...(params.model !== undefined ? { model: params.model } : {}),
    });
  }

  /** Lists sessions known to the agent. */
  listSessions(cwd?: string): Promise<ListSessionsResult> {
    return this.request<ListSessionsResult>("session/list", cwd ? { cwd } : {});
  }

  /** Updates a session config option (e.g. `"model"`). */
  setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<{ configOptions?: ConfigOption[] }> {
    return this.request("session/set_config_option", { sessionId, configId, value });
  }

  /** Closes a session and frees its state on the agent. */
  closeSession(sessionId: string): Promise<void> {
    return this.request<void>("session/close", { sessionId });
  }

  /** Sends a `session/cancel` notification to abort an active turn. */
  cancel(sessionId: string): Promise<void> {
    return this.notify("session/cancel", { sessionId });
  }

  /**
   * Sends a prompt turn to `sessionId`, streams updates to listeners (plus optional per-call `onUpdate`),
   * and resolves with the aggregated assistant text, thoughts, tool calls, images, and stop reason.
   */
  async prompt(
    sessionId: string,
    content: string | ContentBlock[],
    options: { onUpdate?: (update: SessionUpdate) => void } = {},
  ): Promise<PromptTurnSummary> {
    const blocks: ContentBlock[] =
      typeof content === "string" ? [{ type: "text", text: content }] : content;

    let text = "";
    let thoughts = "";
    let usage: UsageInfo | undefined;
    const toolMap = new Map<string, CollectedToolCall>();
    const images: { data: string; mimeType: string }[] = [];

    const unsub = this.onUpdate((notif) => {
      if (notif.sessionId !== sessionId) return;
      const u = notif.update;
      options.onUpdate?.(u);
      switch (u.sessionUpdate) {
        case "agent_message_chunk":
          if (u.content.type === "text") text += u.content.text;
          else if (u.content.type === "image") images.push({ data: u.content.data, mimeType: u.content.mimeType });
          break;
        case "agent_thought_chunk":
          if (u.content.type === "text") thoughts += u.content.text;
          break;
        case "tool_call":
          toolMap.set(u.toolCallId, {
            toolCallId: u.toolCallId,
            title: u.title,
            status: u.status,
            rawInput: u.rawInput,
            content: [],
          });
          break;
        case "tool_call_update": {
          const existing = toolMap.get(u.toolCallId) ?? {
            toolCallId: u.toolCallId,
            title: u.title ?? u.toolCallId,
            status: u.status ?? "in_progress",
            content: [],
          };
          if (u.title) existing.title = u.title;
          if (u.status) existing.status = u.status;
          if (u.rawInput !== undefined) existing.rawInput = u.rawInput;
          if (u.rawOutput !== undefined) existing.rawOutput = u.rawOutput;
          if (u.content) {
            for (const c of u.content) {
              existing.content.push(c.content);
              if (c.content.type === "image") {
                images.push({ data: c.content.data, mimeType: c.content.mimeType });
              }
            }
          }
          toolMap.set(u.toolCallId, existing);
          break;
        }
        case "usage_update":
          usage = u.usage;
          break;
        case "state_update":
          if (u.usage) usage = u.usage;
          break;
      }
    });

    try {
      const res = await this.request<PromptResult>("session/prompt", {
        sessionId,
        prompt: blocks,
      });
      return {
        stopReason: res?.stopReason ?? "end_turn",
        text,
        thoughts,
        toolCalls: Array.from(toolMap.values()),
        images,
        usage: res?.usage ?? usage,
      };
    } finally {
      unsub();
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubMessage();
    this.#unsubClose?.();
    this.#updateListeners.clear();
    const err = new AcpError(-32000, "AcpClient disposed");
    for (const { reject } of this.#pending.values()) reject(err);
    this.#pending.clear();
    this.#transport.close();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}
