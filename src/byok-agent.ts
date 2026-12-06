import type {
  AcpToolDefinition,
  AcpTransport,
  ConfigOption,
  ContentBlock,
  FetchLike,
  InitializeResult,
  JsonRpcMessage,
  JsonRpcRequest,
  ListSessionsResult,
  McpHandlerLike,
  NewSessionParams,
  NewSessionResult,
  PromptParams,
  PromptResult,
  SessionUpdate,
  SetConfigOptionParams,
  StopReason,
  UsageInfo,
} from "./protocol.js";
import { createMemoryTransportPair } from "./transports.js";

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
    throw new Error(
      `Failed to list tools from MCP handler: ${listResp?.error?.message ?? "empty response"}`,
    );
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
        async execute(args) {
          const callResp = await handler.handleRequest({
            jsonrpc: "2.0",
            id: `acp-web-call-${callCounter++}`,
            method: "tools/call",
            params: { name: rawName, arguments: args },
          });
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
              } else if (
                rec.type === "image" &&
                typeof rec.data === "string" &&
                typeof rec.mimeType === "string"
              ) {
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
  | { type: "image_url"; image_url: { url: string } };

export interface OpenAiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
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

export interface ByokModelOption {
  id: string;
  name?: string;
  description?: string;
}

export interface ByokAcpAgentOptions {
  /** API key (sent as `Authorization: Bearer <apiKey>`). Can also be updated via `setApiKey()`. */
  apiKey: string;
  /** Default model ID (e.g. `"anthropic/claude-sonnet-4"`, `"google/gemini-2.5-pro"`, `"openai/gpt-4.1"`). */
  model: string;
  /** OpenAI-compatible base URL. Defaults to `"https://openrouter.ai/api/v1"`. */
  baseUrl?: string;
  /** Optional extra HTTP headers (e.g. OpenRouter `HTTP-Referer`, `X-Title`). */
  headers?: Record<string, string>;
  /** Default system prompt applied to new sessions unless overridden in `session/new`. */
  systemPrompt?: string;
  /** Inline browser/JS tools exposed to the model. */
  tools?: AcpToolDefinition[];
  /** MCP handlers (e.g. `formcad/mcp` `createMcpHandler()`) whose tools are auto-discovered and wired into the agent. */
  mcpHandlers?: McpHandlerLike[];
  /** Optional selectable models exposed as ACP `configOptions` (`id: "model"`). */
  availableModels?: ByokModelOption[];
  /** Maximum tool-calling loop iterations per prompt turn. Defaults to `12`. */
  maxSteps?: number;
  /** Optional sampling temperature. */
  temperature?: number;
  /** Optional max output tokens per LLM call. */
  maxTokens?: number;
  /** When `true` (default), tool-returned `image` blocks are forwarded to the model as vision `image_url` attachments. */
  sendImagesToModel?: boolean;
  /** Optional persistence backend (e.g. `window.localStorage`) to persist conversation sessions across reloads. */
  storage?: ByokSessionStorage;
  /** Storage key prefix when `storage` is provided. Defaults to `"acp-web:byok"`. */
  storageKey?: string;
  /** Custom `fetch` implementation (useful for unit tests or proxies). */
  fetch?: FetchLike;
}

interface ByokSessionState {
  sessionId: string;
  cwd: string;
  title?: string;
  model: string;
  systemPrompt?: string;
  messages: OpenAiChatMessage[];
  updatedAt: string;
  activeController?: AbortController;
}

interface PersistedSessionSnapshot {
  sessionId: string;
  cwd: string;
  title?: string;
  model: string;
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
  readonly #baseUrl: string;
  readonly #headers: Record<string, string>;
  readonly #defaultSystemPrompt?: string;
  readonly #inlineTools: AcpToolDefinition[];
  readonly #mcpHandlers: McpHandlerLike[];
  readonly #availableModels: ByokModelOption[];
  readonly #maxSteps: number;
  readonly #temperature?: number;
  readonly #maxTokens?: number;
  readonly #sendImagesToModel: boolean;
  readonly #storage?: ByokSessionStorage;
  readonly #storageKey: string;
  readonly #fetch: FetchLike;

  readonly #sessions = new Map<string, ByokSessionState>();
  #resolvedTools: AcpToolDefinition[] | null = null;
  #transport: AcpTransport | null = null;
  #unsubMessage?: () => void;
  #sessionCounter = 1;

  constructor(options: ByokAcpAgentOptions) {
    this.#apiKey = options.apiKey;
    this.#defaultModel = options.model;
    this.#baseUrl = (options.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/+$/, "");
    this.#headers = { ...options.headers };
    this.#defaultSystemPrompt = options.systemPrompt;
    this.#inlineTools = [...(options.tools ?? [])];
    this.#mcpHandlers = [...(options.mcpHandlers ?? [])];
    this.#availableModels = options.availableModels ?? [];
    this.#maxSteps = Math.max(1, options.maxSteps ?? 12);
    this.#temperature = options.temperature;
    this.#maxTokens = options.maxTokens;
    this.#sendImagesToModel = options.sendImagesToModel ?? true;
    this.#storage = options.storage;
    this.#storageKey = options.storageKey ?? "acp-web:byok";
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

    this.#restoreSessions();
  }

  /** Updates the BYOK API key at runtime (e.g. when the user enters or rotates their key in UI settings). */
  setApiKey(apiKey: string): void {
    this.#apiKey = apiKey;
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

  /** Attaches this agent to the agent-side `AcpTransport`. */
  attach(transport: AcpTransport): () => void {
    this.#unsubMessage?.();
    this.#transport = transport;
    this.#unsubMessage = transport.onMessage((msg) => {
      void this.#handleMessage(msg);
    });
    return () => {
      this.#unsubMessage?.();
      this.#unsubMessage = undefined;
      this.#transport = null;
    };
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

  #buildConfigOptions(session: ByokSessionState): ConfigOption[] {
    const options =
      this.#availableModels.length > 0
        ? this.#availableModels.map((m) => ({
            value: m.id,
            name: m.name ?? m.id,
            description: m.description,
          }))
        : [{ value: session.model, name: session.model }];
    if (!options.some((o) => o.value === session.model)) {
      options.unshift({ value: session.model, name: session.model, description: undefined });
    }
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: session.model,
        options,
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
          systemPrompt: snap.systemPrompt,
          messages: snap.messages,
          updatedAt: snap.updatedAt ?? new Date().toISOString(),
        });
      }
    } catch {
      // Ignore corrupt stored state
    }
  }

  async #handleMessage(msg: JsonRpcMessage): Promise<void> {
    // Notifications
    if ("method" in msg && !("id" in msg)) {
      if (msg.method === "session/cancel") {
        const sid = (msg.params as { sessionId?: string } | undefined)?.sessionId;
        if (sid) {
          this.#sessions.get(sid)?.activeController?.abort();
        }
      }
      return;
    }

    // Requests
    if ("method" in msg && "id" in msg) {
      const req = msg as JsonRpcRequest;
      try {
        const result = await this.#dispatchRequest(req);
        this.#send({ jsonrpc: "2.0", id: req.id, result });
      } catch (err) {
        const code =
          typeof (err as { code?: unknown })?.code === "number"
            ? ((err as { code: number }).code)
            : -32603;
        const message = err instanceof Error ? err.message : String(err);
        this.#send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code, message },
        });
      }
    }
  }

  async #dispatchRequest(req: JsonRpcRequest): Promise<unknown> {
    const params = (req.params ?? {}) as Record<string, unknown>;

    switch (req.method) {
      case "initialize": {
        const res: InitializeResult = {
          protocolVersion: 1,
          agentInfo: {
            name: "acp-web-byok",
            title: "BYOK Browser Agent",
            version: "0.1.0",
          },
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: {
              image: true,
              embeddedContext: true,
            },
          },
        };
        return res;
      }

      case "session/new": {
        const p = params as NewSessionParams;
        const sessionId =
          typeof globalThis.crypto?.randomUUID === "function"
            ? `byok_${globalThis.crypto.randomUUID()}`
            : `byok_${Date.now()}_${this.#sessionCounter++}`;
        const model = p.model ?? this.#defaultModel;
        const systemPrompt = p.systemPrompt ?? this.#defaultSystemPrompt;
        const messages: OpenAiChatMessage[] = [];
        if (systemPrompt) {
          messages.push({ role: "system", content: systemPrompt });
        }
        const session: ByokSessionState = {
          sessionId,
          cwd: p.cwd ?? "/",
          model,
          systemPrompt,
          messages,
          updatedAt: new Date().toISOString(),
        };
        this.#sessions.set(sessionId, session);
        this.#persistSessions();

        // Warm tool discovery so errors surface early
        await this.#getTools();

        const res: NewSessionResult = {
          sessionId,
          configOptions: this.#buildConfigOptions(session),
          models: {
            currentModelId: session.model,
            availableModels: this.#availableModels.map((m) => ({
              modelId: m.id,
              name: m.name ?? m.id,
            })),
          },
        };
        return res;
      }

      case "session/list": {
        const res: ListSessionsResult = {
          sessions: Array.from(this.#sessions.values()).map((s) => ({
            sessionId: s.sessionId,
            title: s.title,
            cwd: s.cwd,
            updatedAt: s.updatedAt,
          })),
        };
        return res;
      }

      case "session/set_config_option": {
        const p = params as unknown as SetConfigOptionParams;
        const session = this.#sessions.get(p.sessionId);
        if (!session) {
          throw Object.assign(new Error(`Unknown session "${p.sessionId}"`), { code: -32602 });
        }
        if (p.configId === "model") {
          session.model = p.value;
          session.updatedAt = new Date().toISOString();
          const configOptions = this.#buildConfigOptions(session);
          this.#persistSessions();
          this.#emitUpdate(session.sessionId, {
            sessionUpdate: "config_option_update",
            configOptions,
          });
          return { configOptions };
        }
        throw Object.assign(new Error(`Unsupported configId "${p.configId}"`), { code: -32602 });
      }

      case "session/close": {
        const sid = String(params.sessionId ?? "");
        const session = this.#sessions.get(sid);
        if (session) {
          session.activeController?.abort();
          this.#sessions.delete(sid);
          this.#persistSessions();
        }
        return {};
      }

      case "session/prompt": {
        return await this.#runPrompt(params as unknown as PromptParams);
      }

      default:
        throw Object.assign(new Error(`Method not found: ${req.method}`), { code: -32601 });
    }
  }

  async #runPrompt(params: PromptParams): Promise<PromptResult> {
    const session = this.#sessions.get(params.sessionId);
    if (!session) {
      throw Object.assign(new Error(`Unknown session "${params.sessionId}"`), { code: -32602 });
    }
    if (!this.#apiKey) {
      throw Object.assign(
        new Error("Missing API key for ByokAcpAgent. Provide options.apiKey or call setApiKey()."),
        { code: -32001 },
      );
    }

    // Abort any overlapping run on the same session
    session.activeController?.abort();
    const controller = new AbortController();
    session.activeController = controller;

    // Append user prompt to conversation history
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    const userContent = contentBlocksToOpenAiContent(blocks);
    session.messages.push({ role: "user", content: userContent });
    session.updatedAt = new Date().toISOString();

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
        });
      }
    }

    this.#emitUpdate(session.sessionId, { sessionUpdate: "state_update", state: "running" });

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

    const totalUsage: Required<UsageInfo> = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    let hasUsage = false;
    let stopReason: StopReason = "end_turn";

    try {
      for (let step = 0; step < this.#maxSteps; step++) {
        if (controller.signal.aborted) {
          stopReason = "cancelled";
          break;
        }

        const stepRes = await this.#streamCompletion(session, openAiTools, controller.signal);

        if (stepRes.usage) {
          hasUsage = true;
          totalUsage.inputTokens += stepRes.usage.inputTokens ?? 0;
          totalUsage.outputTokens += stepRes.usage.outputTokens ?? 0;
          totalUsage.totalTokens += stepRes.usage.totalTokens ?? 0;
        }

        // Record assistant message in history
        const assistantMsg: OpenAiChatMessage = {
          role: "assistant",
          content: stepRes.text || (stepRes.toolCalls.length > 0 ? null : ""),
          ...(stepRes.toolCalls.length > 0 ? { tool_calls: stepRes.toolCalls } : {}),
        };
        session.messages.push(assistantMsg);
        session.updatedAt = new Date().toISOString();

        if (controller.signal.aborted) {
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
            sessionUpdate: "tool_call",
            toolCallId: tc.id,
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
                  text: `Tool "${tc.function.name}" threw: ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                },
              ];
            }
          }

          this.#emitUpdate(session.sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: tc.id,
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
        }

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
        this.#emitUpdate(session.sessionId, {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "error",
        });
        throw err;
      }
    } finally {
      if (session.activeController === controller) {
        session.activeController = undefined;
      }
      this.#persistSessions();
    }

    const usageOut = hasUsage ? totalUsage : undefined;
    if (usageOut) {
      this.#emitUpdate(session.sessionId, {
        sessionUpdate: "usage_update",
        usage: usageOut,
      });
    }
    this.#emitUpdate(session.sessionId, {
      sessionUpdate: "state_update",
      state: "idle",
      stopReason,
      ...(usageOut ? { usage: usageOut } : {}),
    });

    return {
      stopReason,
      ...(usageOut ? { usage: usageOut } : {}),
    };
  }

  async #streamCompletion(
    session: ByokSessionState,
    openAiTools:
      | { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }[]
      | undefined,
    signal: AbortSignal,
  ): Promise<{
    text: string;
    toolCalls: OpenAiToolCall[];
    finishReason?: string;
    usage?: UsageInfo;
  }> {
    const body: Record<string, unknown> = {
      model: session.model,
      messages: session.messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(openAiTools ? { tools: openAiTools } : {}),
      ...(this.#temperature !== undefined ? { temperature: this.#temperature } : {}),
      ...(this.#maxTokens !== undefined ? { max_tokens: this.#maxTokens } : {}),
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

    if (!response.ok) {
      const errBody = await response.text().catch(() => response.statusText);
      throw Object.assign(
        new Error(`Model API error (${response.status}): ${errBody.slice(0, 600)}`),
        { code: -32000 - response.status },
      );
    }

    const contentType = response.headers.get("content-type") ?? "";

    // Handle non-streaming JSON fallback cleanly (some gateways ignore stream: true)
    if (!contentType.includes("text/event-stream") || !response.body) {
      const data = (await response.json()) as Record<string, unknown>;
      return this.#handleJsonCompletion(session.sessionId, data);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let finishReason: string | undefined;
    let usage: UsageInfo | undefined;
    const toolAcc = new Map<number, { id: string; name: string; arguments: string }>();

    const processChunk = (jsonStr: string) => {
      if (!jsonStr || jsonStr === "[DONE]") return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(jsonStr) as Record<string, unknown>;
      } catch {
        return;
      }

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
          content: { type: "text", text: thought },
        });
      }

      if (typeof delta.content === "string" && delta.content.length > 0) {
        text += delta.content;
        this.#emitUpdate(session.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta.content },
        });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const item of delta.tool_calls as Record<string, unknown>[]) {
          const idx = typeof item.index === "number" ? item.index : toolAcc.size;
          const cur = toolAcc.get(idx) ?? {
            id: `call_${idx + 1}`,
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
            processChunk(line.slice(5).trim());
          }
        }
      }
      if (buffer.trim().startsWith("data:")) {
        processChunk(buffer.trim().slice(5).trim());
      }
    } finally {
      reader.releaseLock();
    }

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
  ): {
    text: string;
    toolCalls: OpenAiToolCall[];
    finishReason?: string;
    usage?: UsageInfo;
  } {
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
        content: { type: "text", text: thought },
      });
    }
    const text = typeof msg.content === "string" ? msg.content : "";
    if (text) {
      this.#emitUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    }
    const rawToolCalls = Array.isArray(msg.tool_calls)
      ? (msg.tool_calls as OpenAiToolCall[])
      : [];
    const usage =
      data.usage && typeof data.usage === "object"
        ? parseOpenAiUsage(data.usage as Record<string, unknown>)
        : undefined;
    return {
      text,
      toolCalls: rawToolCalls,
      finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : undefined,
      usage,
    };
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
      detach();
      origClose();
    },
    agent,
  };
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function contentBlocksToOpenAiContent(blocks: ContentBlock[]): string | ChatMessageContentPart[] {
  const hasImage = blocks.some((b) => b.type === "image");
  if (!hasImage) {
    return blocks
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  }
  return blocks.map((b): ChatMessageContentPart => {
    if (b.type === "text") return { type: "text", text: b.text };
    return {
      type: "image_url",
      image_url: { url: `data:${b.mimeType};base64,${b.data}` },
    };
  });
}

function parseOpenAiUsage(raw: Record<string, unknown>): UsageInfo {
  const inputTokens =
    typeof raw.prompt_tokens === "number"
      ? raw.prompt_tokens
      : typeof raw.input_tokens === "number"
        ? raw.input_tokens
        : undefined;
  const outputTokens =
    typeof raw.completion_tokens === "number"
      ? raw.completion_tokens
      : typeof raw.output_tokens === "number"
        ? raw.output_tokens
        : undefined;
  const totalTokens =
    typeof raw.total_tokens === "number"
      ? raw.total_tokens
      : inputTokens !== undefined && outputTokens !== undefined
        ? inputTokens + outputTokens
        : undefined;
  return { inputTokens, outputTokens, totalTokens };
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
