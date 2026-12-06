/**
 * Spec-aligned Agent Client Protocol (ACP v1 / v2) JSON-RPC 2.0 wire types
 * and transport/tool abstractions.
 */

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

// -----------------------------------------------------------------------------
// Content blocks
// -----------------------------------------------------------------------------

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

// -----------------------------------------------------------------------------
// ACP Core Requests & Responses
// -----------------------------------------------------------------------------

export interface ImplementationInfo {
  name: string;
  title?: string;
  version: string;
}

export interface InitializeParams {
  protocolVersion: number;
  clientInfo?: ImplementationInfo;
  clientCapabilities?: Record<string, unknown>;
}

export interface InitializeResult {
  protocolVersion: number;
  agentInfo?: ImplementationInfo;
  agentCapabilities?: Record<string, unknown>;
  authMethods?: unknown[];
}

export interface McpServerConfig {
  name: string;
  type?: "http" | "sse" | "stdio" | "acp";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface ConfigOption {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  currentValue: string;
  options?: { value: string; name?: string; description?: string }[];
}

export interface NewSessionParams {
  cwd?: string;
  mcpServers?: McpServerConfig[];
  /** Optional system instructions (supported by ByokAcpAgent and agents advertising systemPrompt). */
  systemPrompt?: string;
  /** Optional initial model ID. */
  model?: string;
}

export interface NewSessionResult {
  sessionId: string;
  configOptions?: ConfigOption[];
  models?: { currentModelId: string; availableModels?: { modelId: string; name?: string }[] };
}

export interface SessionInfo {
  sessionId: string;
  title?: string;
  cwd?: string;
  updatedAt?: string;
}

export interface ListSessionsResult {
  sessions: SessionInfo[];
}

export interface PromptParams {
  sessionId: string;
  prompt: ContentBlock[];
}

export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled"
  | "error";

export interface UsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface PromptResult {
  stopReason: StopReason;
  usage?: UsageInfo;
}

export interface SetConfigOptionParams {
  sessionId: string;
  configId: string;
  value: string;
}

// -----------------------------------------------------------------------------
// Session Updates (streaming notifications from agent -> client)
// -----------------------------------------------------------------------------

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

export type SessionUpdate =
  | {
      sessionUpdate: "agent_message_chunk";
      content: ContentBlock;
      messageId?: string;
    }
  | {
      sessionUpdate: "agent_thought_chunk";
      content: ContentBlock;
      messageId?: string;
    }
  | {
      sessionUpdate: "tool_call";
      toolCallId: string;
      title: string;
      kind?: string;
      status: ToolCallStatus;
      rawInput?: unknown;
    }
  | {
      sessionUpdate: "tool_call_update";
      toolCallId: string;
      title?: string;
      status?: ToolCallStatus;
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: { type: "content"; content: ContentBlock }[];
    }
  | {
      sessionUpdate: "state_update";
      state: "running" | "idle" | "requires_action";
      stopReason?: StopReason;
      usage?: UsageInfo;
    }
  | {
      sessionUpdate: "usage_update";
      usage: UsageInfo;
    }
  | {
      sessionUpdate: "session_info_update";
      title?: string;
    }
  | {
      sessionUpdate: "config_option_update";
      configOptions: ConfigOption[];
    };

export interface SessionUpdateNotification {
  sessionId: string;
  update: SessionUpdate;
}

// -----------------------------------------------------------------------------
// Transport & Client-side Tool / MCP Abstractions
// -----------------------------------------------------------------------------

export interface AcpTransport {
  /** Optional promise that resolves once the underlying socket/connection is open. */
  readonly ready?: Promise<void>;
  send(message: JsonRpcMessage): void | Promise<void>;
  onMessage(handler: (message: JsonRpcMessage) => void): () => void;
  onClose?(handler: (reason?: unknown) => void): () => void;
  close(): void;
}

/** Standard Fetch-compatible function signature (works across Browser, Node, Deno, and Bun). */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface AcpToolExecutionContext {
  sessionId: string;
  toolCallId: string;
  signal: AbortSignal;
}

/** Tool definition executable by `ByokAcpAgent` (or bridged from any MCP handler). */
export interface AcpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  execute(
    args: Record<string, unknown>,
    ctx: AcpToolExecutionContext,
  ): Promise<string | ContentBlock[] | { content: ContentBlock[]; isError?: boolean }>;
}

/** Minimal MCP JSON-RPC handler interface (compatible with `formcad/mcp`'s `createMcpHandler()`). */
export interface McpHandlerLike {
  handleRequest(req: {
    jsonrpc: "2.0";
    id?: string | number | null;
    method: string;
    params?: Record<string, unknown>;
  }): Promise<{
    jsonrpc: "2.0";
    id: string | number | null;
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
  } | null>;
}

/** Structured ACP protocol error thrown by `AcpClient`. */
export class AcpError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpError";
    this.code = code;
    this.data = data;
  }
}
