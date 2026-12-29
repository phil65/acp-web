/**
 * Spec-aligned Agent Client Protocol (ACP v2) JSON-RPC 2.0 wire types
 * and transport/tool abstractions.
 *
 * Hand-written against the ACP v2 schema (`PROTOCOL_VERSION = 2`) with zero
 * runtime dependencies and no Node-specific types.
 */

export const PROTOCOL_VERSION = 2;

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

export type Meta = Record<string, unknown>;

/** Empty capability marker object (`{}` means supported; omitted or `null` means unsupported). */
export interface CapabilityMarker {
  _meta?: Meta | null;
}

// -----------------------------------------------------------------------------
// Content blocks
// -----------------------------------------------------------------------------

export interface ContentAnnotations {
  audience?: ("assistant" | "user" | string)[] | null;
  lastModified?: string | null;
  priority?: number | null;
  _meta?: Meta | null;
}

export interface TextContent {
  type: "text";
  text: string;
  annotations?: ContentAnnotations | null;
  _meta?: Meta | null;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
  uri?: string | null;
  annotations?: ContentAnnotations | null;
  _meta?: Meta | null;
}

export interface AudioContent {
  type: "audio";
  data: string;
  mimeType: string;
  annotations?: ContentAnnotations | null;
  _meta?: Meta | null;
}

export interface ResourceLinkContent {
  type: "resource_link";
  uri: string;
  name: string;
  title?: string | null;
  description?: string | null;
  mimeType?: string | null;
  size?: number | null;
  annotations?: ContentAnnotations | null;
  _meta?: Meta | null;
}

export type EmbeddedResourceContents =
  | { uri: string; text: string; mimeType?: string | null; _meta?: Meta | null }
  | { uri: string; blob: string; mimeType?: string | null; _meta?: Meta | null };

export interface EmbeddedResourceContent {
  type: "resource";
  resource: EmbeddedResourceContents;
  annotations?: ContentAnnotations | null;
  _meta?: Meta | null;
}

export interface SkillReferenceContent {
  type: "skill";
  name: string;
  _meta?: Meta | null;
}

export type ContentBlock =
  TextContent | ImageContent | AudioContent | ResourceLinkContent | EmbeddedResourceContent | SkillReferenceContent;

// -----------------------------------------------------------------------------
// Initialization & Capabilities (ACP v2)
// -----------------------------------------------------------------------------

export interface Implementation {
  name: string;
  title?: string | null;
  version: string;
  _meta?: Meta | null;
}

/**
 * **UNSTABLE** (ACP RFD #1261): what happens to a `session/prompt` sent while the agent works.
 * `steer` inserts it into the running turn at the next safe point; `queue` holds it until the
 * turn ends and starts a new turn with it.
 */
export type PromptDelivery = "steer" | "queue";

/** **UNSTABLE** (ACP RFD #1261): the `delivery` values an agent accepts (missing or `null` = unsupported). */
export interface PromptDeliveryCapabilities {
  steer?: CapabilityMarker | null;
  queue?: CapabilityMarker | null;
  _meta?: Meta | null;
}

export interface PromptCapabilities {
  image?: CapabilityMarker | null;
  audio?: CapabilityMarker | null;
  embeddedContext?: CapabilityMarker | null;
  skill?: { inline?: CapabilityMarker | null; _meta?: Meta | null } | null;
  /** **UNSTABLE** (ACP RFD #1261): supported `session/prompt` `delivery` values. */
  delivery?: PromptDeliveryCapabilities | null;
  _meta?: Meta | null;
}

export interface McpCapabilities {
  stdio?: CapabilityMarker | null;
  http?: CapabilityMarker | null;
  acp?: CapabilityMarker | null;
  _meta?: Meta | null;
}

export interface SessionSystemPromptCapabilities {
  mode?: {
    override?: CapabilityMarker | null;
    _meta?: Meta | null;
  } | null;
  _meta?: Meta | null;
}

export interface SessionCapabilities {
  prompt?: PromptCapabilities | null;
  mcp?: McpCapabilities | null;
  delete?: CapabilityMarker | null;
  additionalDirectories?: CapabilityMarker | null;
  systemPrompt?: SessionSystemPromptCapabilities | null;
  fork?: CapabilityMarker | null;
  archive?: CapabilityMarker | null;
  status?: CapabilityMarker | null;
  options?: CapabilityMarker | null;
  title?: CapabilityMarker | null;
  _meta?: Meta | null;
}

export interface AgentCapabilities {
  session?: SessionCapabilities | null;
  auth?: { status?: CapabilityMarker | null; _meta?: Meta | null } | null;
  providers?: CapabilityMarker | null;
  /** **UNSTABLE**: `{}` means the agent answers `quota/status` and may send `quota/status_update`. */
  quota?: CapabilityMarker | null;
  _meta?: Meta | null;
}

export interface ClientCapabilities {
  auth?: { terminal?: CapabilityMarker | null; _meta?: Meta | null } | null;
  elicitation?: {
    form?: CapabilityMarker | null;
    url?: CapabilityMarker | null;
    _meta?: Meta | null;
  } | null;
  session?: {
    promptSuggestions?: Record<string, unknown> | null;
    commands?: { skill?: CapabilityMarker | null; _meta?: Meta | null } | null;
    _meta?: Meta | null;
  } | null;
  _meta?: Meta | null;
}

export interface AuthMethod {
  type: "agent" | "terminal" | string;
  methodId: string;
  name: string;
  description?: string | null;
  /** `terminal`: what to add to the agent's command and its environment to log in. */
  args?: string[] | null;
  env?: { name: string; value: string }[] | null;
  _meta?: Meta | null;
}

export interface InitializeRequest {
  protocolVersion: number;
  info: Implementation;
  capabilities?: ClientCapabilities;
  _meta?: Meta | null;
}

export interface InitializeResponse {
  protocolVersion: number;
  info: Implementation;
  capabilities?: AgentCapabilities;
  authMethods?: AuthMethod[];
  _meta?: Meta | null;
}

// -----------------------------------------------------------------------------
// MCP Servers (ACP v2)
// -----------------------------------------------------------------------------

export interface HttpHeader {
  name: string;
  value: string;
  _meta?: Meta | null;
}

export interface EnvVariable {
  name: string;
  value: string;
  _meta?: Meta | null;
}

export interface McpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers?: HttpHeader[];
  _meta?: Meta | null;
}

export interface McpServerAcp {
  type: "acp";
  name: string;
  serverId: string;
  _meta?: Meta | null;
}

export interface McpServerStdio {
  type: "stdio";
  name: string;
  command: string;
  args?: string[];
  env?: EnvVariable[];
  _meta?: Meta | null;
}

export type McpServer = McpServerHttp | McpServerAcp | McpServerStdio;

// -----------------------------------------------------------------------------
// MCP over ACP (`mcp/message`, unstable — same shape in v1 and v2 schema)
// -----------------------------------------------------------------------------

export interface McpError {
  code: number;
  message: string;
  data?: unknown;
  [key: string]: unknown;
}

export interface MessageMcpRequest {
  serverId: string;
  requestId: string;
  method: string;
  params?: Record<string, unknown> | null;
  sessionId?: string | null;
  toolCallId?: string | null;
  _meta?: Meta | null;
}

export type MessageMcpResponse = { result: unknown; _meta?: Meta | null } | { error: McpError; _meta?: Meta | null };

export interface MessageMcpNotification {
  serverId: string;
  requestId?: string;
  method: string;
  params?: Record<string, unknown> | null;
  _meta?: Meta | null;
}

// -----------------------------------------------------------------------------
// Session Configuration Options & Commands (ACP v2)
// -----------------------------------------------------------------------------

export type SessionConfigOptionCategory = "mode" | "model" | "model_config" | "speed" | "thought_level" | string;

export interface SessionConfigSelectOption {
  value: string;
  name: string;
  description?: string | null;
  _meta?: Meta | null;
}

export interface SessionConfigSelectGroup {
  groupId: string;
  name: string;
  options: SessionConfigSelectOption[];
  _meta?: Meta | null;
}

export type SessionConfigSelectOptions = SessionConfigSelectOption[] | SessionConfigSelectGroup[];

interface SessionConfigOptionBase {
  configId: string;
  name: string;
  description?: string | null;
  category?: SessionConfigOptionCategory | null;
  _meta?: Meta | null;
}

export interface SessionConfigSelectOptionItem extends SessionConfigOptionBase {
  type: "select";
  currentValue: string;
  options: SessionConfigSelectOptions;
}

export interface SessionConfigBooleanOptionItem extends SessionConfigOptionBase {
  type: "boolean";
  currentValue: boolean;
}

export type SessionConfigOption = SessionConfigSelectOptionItem | SessionConfigBooleanOptionItem;

/** The model a list of config options has selected, and the ones it offers (`findModelOption`). */
export interface ModelOption {
  /** The option's id, for `setConfigOption` or an initial `configOptions` entry. */
  configId: string;
  currentValue: string;
  /** The models offered, without their groups. */
  choices: SessionConfigSelectOption[];
}

/** Finds the select option with category `model`; `null` when the agent offers none. */
export function findModelOption(configOptions: readonly SessionConfigOption[] | null | undefined): ModelOption | null {
  if (!Array.isArray(configOptions)) return null;
  for (const option of configOptions as readonly SessionConfigOption[]) {
    if (option.type !== "select" || option.category !== "model") continue;
    const entries: (SessionConfigSelectOption | SessionConfigSelectGroup)[] = option.options ?? [];
    return {
      configId: option.configId,
      currentValue: option.currentValue,
      choices: entries.flatMap((entry) => ("options" in entry ? entry.options : [entry])),
    };
  }
  return null;
}

export type InitialSessionConfigOption = ({ type: "id"; value: string } | { type: "boolean"; value: boolean }) & {
  configId: string;
  _meta?: Meta | null;
};

export type SetSessionConfigOptionRequest = ({ type: "id"; value: string } | { type: "boolean"; value: boolean }) & {
  sessionId: string;
  configId: string;
  _meta?: Meta | null;
};

export interface SetSessionConfigOptionResponse {
  configOptions: SessionConfigOption[];
  _meta?: Meta | null;
}

export type AvailableCommandInput = {
  type: "text";
  hint: string;
  _meta?: Meta | null;
};

export type AvailableCommand =
  | {
      type: "command";
      name: string;
      description: string;
      input?: AvailableCommandInput | null;
      _meta?: Meta | null;
    }
  | {
      type: "skill";
      name: string;
      description: string;
      path?: string | null;
      _meta?: Meta | null;
    };

// -----------------------------------------------------------------------------
// System Prompt & Session Lifecycle (ACP v2)
// -----------------------------------------------------------------------------

export type SystemPromptMode = "append" | "override" | string;

export interface SystemPrompt {
  mode: SystemPromptMode;
  content: ContentBlock[];
  _meta?: Meta | null;
}

export interface NewSessionRequest {
  cwd: string;
  additionalDirectories?: string[];
  mcpServers?: McpServer[];
  systemPrompt?: SystemPrompt | null;
  configOptions?: InitialSessionConfigOption[];
  _meta?: Meta | null;
}

export interface NewSessionResponse {
  sessionId: string;
  configOptions?: SessionConfigOption[];
  availableCommands?: AvailableCommand[];
  _meta?: Meta | null;
}

export type ReplayFrom = {
  type: "start";
  _meta?: Meta | null;
};

export interface ResumeSessionRequest {
  sessionId: string;
  cwd: string;
  additionalDirectories?: string[];
  mcpServers?: McpServer[];
  replayFrom?: ReplayFrom | null;
  systemPrompt?: SystemPrompt | null;
  configOptions?: InitialSessionConfigOption[];
  _meta?: Meta | null;
}

export interface ResumeSessionResponse {
  configOptions?: SessionConfigOption[];
  availableCommands?: AvailableCommand[];
  _meta?: Meta | null;
}

/**
 * Parameters of `session/options` (needs `capabilities.session.options`): asks which config
 * options a session would start with, without creating or resuming one.
 */
export interface SessionOptionsRequest {
  cwd: string;
  additionalDirectories?: string[];
  /** An existing session to ask about; omitted or `null` means a new session. */
  sessionId?: string | null;
  _meta?: Meta | null;
}

/** Result of `session/options`: a snapshot; what a session really has is in its setup response. */
export interface SessionOptionsResponse {
  configOptions?: SessionConfigOption[];
  availableCommands?: AvailableCommand[];
  _meta?: Meta | null;
}

export interface CloseSessionRequest {
  sessionId: string;
  _meta?: Meta | null;
}

export interface CloseSessionResponse {
  _meta?: Meta | null;
}

export interface ListSessionsRequest {
  cwd?: string | null;
  cursor?: string | null;
  archived?: "exclude" | "include" | "only" | string | null;
  _meta?: Meta | null;
}

export interface SessionInfo {
  sessionId: string;
  cwd: string;
  additionalDirectories?: string[];
  title?: string | null;
  updatedAt?: string | null;
  archived?: boolean | null;
  _meta?: Meta | null;
}

export interface ListSessionsResponse {
  sessions: SessionInfo[];
  nextCursor?: string | null;
  _meta?: Meta | null;
}

export interface PromptRequest {
  sessionId: string;
  prompt: ContentBlock[];
  idempotencyKey?: string | null;
  /**
   * **UNSTABLE** (ACP RFD #1261): delivery of a prompt sent while the agent works. Only values
   * advertised in `PromptCapabilities.delivery` may be sent (agents answer `-32602` otherwise).
   */
  delivery?: PromptDelivery | null;
  _meta?: Meta | null;
}

export interface PromptResponse {
  messageId: string;
  _meta?: Meta | null;
}

/** Parameters of `$/cancel_request`: cancel a request the sender issued. */
export interface CancelRequestNotification {
  requestId: string | number;
  _meta?: Meta | null;
}

export interface CancelSessionNotification {
  sessionId: string;
  _meta?: Meta | null;
}

// -----------------------------------------------------------------------------
// Permissions (ACP v2)
// -----------------------------------------------------------------------------

export type PermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: PermissionOptionKind;
  _meta?: Meta | null;
}

export type RequestPermissionSubject =
  | {
      type: "tool_call";
      toolCall: ToolCallUpdate;
      _meta?: Meta | null;
    }
  | {
      type: "command";
      command: string;
      cwd: string;
      toolCallId?: string | null;
      terminalId?: string | null;
      _meta?: Meta | null;
    };

export interface RequestPermissionRequest {
  sessionId: string;
  title: string;
  description?: string | null;
  subject?: RequestPermissionSubject | null;
  options: PermissionOption[];
  _meta?: Meta | null;
}

export type RequestPermissionOutcome =
  { outcome: "cancelled"; _meta?: Meta | null } | { outcome: "selected"; optionId: string; _meta?: Meta | null };

export interface RequestPermissionResponse {
  outcome: RequestPermissionOutcome;
  _meta?: Meta | null;
}

// ============================================================================
// ACP v2 Elicitation (`elicitation/create` & `elicitation/complete`)
// ============================================================================

export type ElicitationStringFormat = "email" | "uri" | "date" | "date-time" | (string & {});

export interface ElicitationEnumOption {
  const: string;
  title: string;
  description?: string | null;
  _meta?: Meta | null;
}

export interface ElicitationStringProperty {
  type: "string";
  title?: string | null;
  description?: string | null;
  minLength?: number | null;
  maxLength?: number | null;
  format?: ElicitationStringFormat | null;
  default?: string | null;
  enum?: string[] | null;
  oneOf?: ElicitationEnumOption[] | null;
  _meta?: Meta | null;
}

export interface ElicitationNumberProperty {
  type: "number";
  title?: string | null;
  description?: string | null;
  minimum?: number | null;
  maximum?: number | null;
  default?: number | null;
  _meta?: Meta | null;
}

export interface ElicitationIntegerProperty {
  type: "integer";
  title?: string | null;
  description?: string | null;
  minimum?: number | null;
  maximum?: number | null;
  default?: number | null;
  _meta?: Meta | null;
}

export interface ElicitationBooleanProperty {
  type: "boolean";
  title?: string | null;
  description?: string | null;
  default?: boolean | null;
  _meta?: Meta | null;
}

export type ElicitationMultiSelectItems =
  | { type: "string"; enum: string[]; _meta?: Meta | null }
  | { anyOf: ElicitationEnumOption[]; _meta?: Meta | null }
  | { type?: string; [key: string]: unknown };

export interface ElicitationMultiSelectProperty {
  type: "array";
  title?: string | null;
  description?: string | null;
  minItems?: number | null;
  maxItems?: number | null;
  items: ElicitationMultiSelectItems;
  default?: string[] | null;
  _meta?: Meta | null;
}

export type ElicitationPropertySchema =
  | ElicitationStringProperty
  | ElicitationNumberProperty
  | ElicitationIntegerProperty
  | ElicitationBooleanProperty
  | ElicitationMultiSelectProperty
  | { type: string; title?: string | null; description?: string | null; [key: string]: unknown };

export interface ElicitationSchema {
  type: "object";
  title?: string | null;
  description?: string | null;
  properties: Record<string, ElicitationPropertySchema>;
  required?: string[] | null;
  _meta?: Meta | null;
}

export interface ElicitationScope {
  sessionId?: string;
  toolCallId?: string | null;
  requestId?: string | number;
  _meta?: Meta | null;
}

export interface FormElicitationRequest extends ElicitationScope {
  mode: "form";
  message: string;
  requestedSchema: ElicitationSchema;
}

export interface UrlElicitationRequest extends ElicitationScope {
  mode: "url";
  message: string;
  elicitationId: string;
  url: string;
}

export type CreateElicitationRequest =
  | FormElicitationRequest
  | UrlElicitationRequest
  | (ElicitationScope & { mode: string; message: string; [key: string]: unknown });

export type ElicitationContentValue = string | number | boolean | string[] | unknown;

export type CreateElicitationResponse =
  | {
      action: "accept";
      content?: Record<string, ElicitationContentValue> | null;
      _meta?: Meta | null;
    }
  | { action: "decline"; _meta?: Meta | null }
  | { action: "cancel"; _meta?: Meta | null }
  | { action: string; [key: string]: unknown };

export interface CompleteElicitationNotification {
  elicitationId: string;
  _meta?: Meta | null;
}

// -----------------------------------------------------------------------------
// Session Updates (streaming notifications from agent -> client, ACP v2)
// -----------------------------------------------------------------------------

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | "error" | string;

/**
 * **UNSTABLE** (ACP token usage): token counts, of model calls (`token_usage`) or of a running
 * total (`cumulativeUsage`). Only `totalTokens` is required; a count that is omitted or `null`
 * is not reported. Each other count is part of a larger one, so they must not be added up.
 */
export interface Usage {
  /** All tokens processed: input plus output. */
  totalTokens: number;
  /** All input tokens, including cached input. Part of `totalTokens`. */
  inputTokens?: number | null;
  /** All generated tokens, including reasoning. Part of `totalTokens`. */
  outputTokens?: number | null;
  /** Output tokens spent on thoughts or reasoning. Part of `outputTokens`. */
  thoughtTokens?: number | null;
  /** Input tokens read from the prompt cache. Part of `inputTokens`. */
  cachedReadTokens?: number | null;
  /** Input tokens written to the prompt cache. Part of `inputTokens`. */
  cachedWriteTokens?: number | null;
  _meta?: Meta | null;
}

/** **UNSTABLE** (ACP token usage): one model's part of a cumulative token total. */
export interface ModelUsage {
  /** The identifier used for the calls (such as the provider's model ID): a label, not parsed. */
  model: string;
  usage: Usage;
  _meta?: Meta | null;
}

/**
 * **UNSTABLE** (ACP token usage): the agent's running total of tokens for a session and its
 * subagents. Each value replaces the last: never add them up, and never add `token_usage` to it.
 */
export interface CumulativeUsage extends Usage {
  /** The total split by model; the entries add up to the total, or to less. */
  models?: ModelUsage[] | null;
}

/**
 * **UNSTABLE** (ACP token usage): `token_usage`, new token usage, usually of one completed
 * model call. No tokens are reported twice, so the updates of a turn (from the `state_update`
 * that leaves `idle` to the one that returns to it) add up to what the turn used: `addUsage`.
 * Sent once, before the turn ends, and never replayed; the session's total is
 * `usage_update.cumulativeUsage`. It replaces the `usage` of the idle state.
 */
export interface TokenUsageUpdate {
  sessionUpdate: "token_usage";
  usage: Usage;
  /** The model that processed these tokens, when the agent reports it. */
  model?: string | null;
  _meta?: Meta | null;
}

const USAGE_COUNTS = ["inputTokens", "outputTokens", "thoughtTokens", "cachedReadTokens", "cachedWriteTokens"] as const;

/**
 * Adds the usage of new model calls (`token_usage`) to a sum (`null` before the first one).
 * A count is in the sum when at least one of the added usages reported it.
 */
export function addUsage(sum: Usage | null | undefined, usage: Usage): Usage {
  const out: Usage = { totalTokens: (sum?.totalTokens ?? 0) + usage.totalTokens };
  for (const key of USAGE_COUNTS) {
    const a = sum?.[key];
    const b = usage[key];
    if (typeof a === "number" || typeof b === "number") out[key] = (a ?? 0) + (b ?? 0);
  }
  return out;
}

export interface Cost {
  amount: number;
  currency: string;
  _meta?: Meta | null;
}

export type ToolKind =
  "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other" | string;

export type ToolCallStatus = "pending" | "in_progress" | "paused" | "completed" | "failed" | "cancelled" | string;

export interface ToolCallLocation {
  path: string;
  line?: number | null;
  _meta?: Meta | null;
}

export interface DiffChange {
  operation: "add" | "modify" | "delete" | "move" | "copy" | string;
  /** The file (absolute); for `move` and `copy` its path afterwards. */
  path?: string;
  /** `move` and `copy`: the path before. */
  oldPath?: string;
  fileType?: "text" | "binary" | "directory" | "symlink" | string | null;
  mimeType?: string | null;
  _meta?: Meta | null;
}

export interface DiffPatch {
  /** `git_patch`: `diff --git` sections with absolute paths, without git's `a/` and `b/`. */
  format: "git_patch" | string;
  text: string;
  _meta?: Meta | null;
}

export type ToolCallContent =
  | { type: "content"; content: ContentBlock; _meta?: Meta | null }
  | {
      type: "diff";
      changes: DiffChange[];
      patch?: DiffPatch | null;
      /**
       * Not part of v2: what an ACP v1 agent sends instead of a patch, kept by the compat layer.
       * The texts of the one file in `changes` (or of the part that changes); `oldText` is `null`
       * for a new file.
       */
      oldText?: string | null;
      newText?: string;
      _meta?: Meta | null;
    }
  | { type: "terminal"; terminalId: string; _meta?: Meta | null }
  | { type: "session"; sessionId: string; _meta?: Meta | null };

export interface ToolCallUpdate {
  toolCallId: string;
  name?: string | null;
  title?: string | null;
  kind?: ToolKind | null;
  status?: ToolCallStatus | null;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  capabilities?: { cancel?: CapabilityMarker | null; _meta?: Meta | null } | null;
  _meta?: Meta | null;
}

export type BackgroundWork =
  | { type: "terminal"; terminalId: string; _meta?: Meta | null }
  | { type: "tool_call"; toolCallId: string; _meta?: Meta | null }
  | { type: "subagent"; sessionId: string; _meta?: Meta | null };

export interface RunningStateUpdate {
  state: "running";
  background?: BackgroundWork[] | null;
  _meta?: Meta | null;
}

export interface RequiresActionStateUpdate {
  state: "requires_action";
  background?: BackgroundWork[] | null;
  _meta?: Meta | null;
}

export interface UnknownStateUpdate {
  state: "unknown";
  background?: BackgroundWork[] | null;
  _meta?: Meta | null;
}

export interface IdleStateUpdate {
  state: "idle";
  stopReason?: StopReason | null;
  error?: JsonRpcErrorObject | null;
  /**
   * The turn's token usage. Removed from ACP in favour of `token_usage` updates; still read
   * from agents that send it. An agent in transition sends both, for the same tokens: when a
   * turn had `token_usage` updates, they are its usage and this is ignored.
   */
  usage?: Usage | null;
  background?: BackgroundWork[] | null;
  _meta?: Meta | null;
}

export type StateUpdate = RunningStateUpdate | IdleStateUpdate | RequiresActionStateUpdate | UnknownStateUpdate;

export interface PlanEntry {
  content: string;
  priority: "high" | "medium" | "low" | string;
  status: "pending" | "in_progress" | "completed" | "cancelled" | string;
  _meta?: Meta | null;
}

export type PlanUpdateContent =
  | { type: "items"; planId: string; entries: PlanEntry[]; _meta?: Meta | null }
  | { type: "markdown"; planId: string; content: string; path?: string | null; _meta?: Meta | null };

/**
 * `usage_update`: context window and cost of a session, as a patch (ACP v2, schema
 * v2.0.0-beta.6). For `used`, `size` and `cost`: omitted keeps the last reported value, `null`
 * clears it, a value replaces it. `_meta`: omitted keeps, `null` clears, an object patches the
 * stored metadata by top-level key (a key set to `null` is removed). ACP v1 agents always send
 * `used` and `size`, a full update that is also a valid patch. `applyUsageUpdate` folds one in.
 */
export interface UsageUpdate {
  sessionUpdate: "usage_update";
  /** Tokens currently in context. */
  used?: number | null;
  /** The context window in tokens. */
  size?: number | null;
  /** The session's cumulative cost. */
  cost?: Cost | null;
  /**
   * **UNSTABLE** (ACP token usage): the running token total of the session and its subagents.
   * A patch field like the others; a value replaces the last one as a whole.
   */
  cumulativeUsage?: CumulativeUsage | null;
  _meta?: Meta | null;
}

/** A session's context usage after folding in `usage_update` patches (see `applyUsageUpdate`). */
export interface UsageState {
  used: number | null;
  size: number | null;
  cost: Cost | null;
  /** **UNSTABLE**: the agent's running token total. Present only while it reports one. */
  cumulativeUsage?: CumulativeUsage;
  /** Present only while the agent has metadata set. */
  _meta?: Meta;
}

/**
 * Applies a `usage_update` patch to the last state (`null` before the first one). Returns
 * `null` when the patch clears everything.
 */
export function applyUsageUpdate(
  prev: UsageState | null,
  update: Omit<UsageUpdate, "sessionUpdate">,
): UsageState | null {
  const pick = <T>(next: T | null | undefined, old: T | null): T | null => (next === undefined ? old : next);
  const used = pick(update.used, prev?.used ?? null);
  const size = pick(update.size, prev?.size ?? null);
  const cost = pick(update.cost, prev?.cost ?? null);
  const total = pick(update.cumulativeUsage, prev?.cumulativeUsage ?? null);
  let meta: Meta | undefined = prev?._meta;
  if (update._meta === null) {
    meta = undefined;
  } else if (update._meta !== undefined) {
    const merged: Meta = { ...meta };
    for (const [key, value] of Object.entries(update._meta)) {
      if (value === null) delete merged[key];
      else merged[key] = value;
    }
    meta = Object.keys(merged).length > 0 ? merged : undefined;
  }
  if (used === null && size === null && cost === null && total === null && meta === undefined) {
    return null;
  }
  return {
    used,
    size,
    cost,
    ...(total ? { cumulativeUsage: total } : {}),
    ...(meta ? { _meta: meta } : {}),
  };
}

export type SessionUpdate =
  | {
      sessionUpdate: "user_message_chunk";
      messageId: string;
      content: ContentBlock;
      _meta?: Meta | null;
    }
  | {
      sessionUpdate: "user_message";
      messageId: string;
      content?: ContentBlock[] | null;
      _meta?: Meta | null;
    }
  | {
      sessionUpdate: "agent_message_chunk";
      messageId: string;
      content: ContentBlock;
      _meta?: Meta | null;
    }
  | {
      sessionUpdate: "agent_message";
      messageId: string;
      content?: ContentBlock[] | null;
      _meta?: Meta | null;
    }
  | {
      sessionUpdate: "agent_thought_chunk";
      messageId: string;
      content: ContentBlock;
      _meta?: Meta | null;
    }
  | {
      sessionUpdate: "agent_thought";
      messageId: string;
      content?: ContentBlock[] | null;
      _meta?: Meta | null;
    }
  | (StateUpdate & { sessionUpdate: "state_update" })
  | (ToolCallUpdate & { sessionUpdate: "tool_call_update" })
  | {
      sessionUpdate: "tool_call_content_chunk";
      toolCallId: string;
      content: ToolCallContent;
      _meta?: Meta | null;
    }
  | {
      sessionUpdate: "plan_update";
      plan: PlanUpdateContent;
      _meta?: Meta | null;
    }
  | {
      sessionUpdate: "plan_removed";
      planId: string;
      _meta?: Meta | null;
    }
  | {
      sessionUpdate: "available_commands_update";
      availableCommands: AvailableCommand[];
      _meta?: Meta | null;
    }
  | {
      sessionUpdate: "config_option_update";
      configOptions: SessionConfigOption[];
      _meta?: Meta | null;
    }
  | {
      sessionUpdate: "session_info_update";
      title?: string | null;
      updatedAt?: string | null;
      _meta?: Meta | null;
    }
  | UsageUpdate
  | TokenUsageUpdate
  | NoticeUpdate
  | CompactionUpdate
  | CompactionSummaryChunk
  | SubagentUpdate
  | SessionMessageUpdate
  | SessionMessageChunk
  | {
      sessionUpdate: "replay_complete";
      _meta?: Meta | null;
    };

/**
 * Announces a subagent as a child session of the session that this update is for, or changes what is
 * known of it (ACP "Subagents"). From then on the child's messages, tool calls and requests come with
 * its own `sessionId`. A patch: a field left out stays, `null` clears it, a value replaces it as a
 * whole. The client can't prompt, resume, close or configure a child.
 */
export interface SubagentUpdate {
  sessionUpdate: "subagent_update";
  /** The child, not the session of this update. */
  sessionId: string;
  /** The parent's name for it, plain text. */
  title?: string | null;
  /** Its role or purpose, Markdown; not the task it was given. */
  description?: string | null;
  /** What the client may send for it: `session/cancel` with `cancel`, else nothing. */
  capabilities?: { cancel?: CapabilityMarker | null; _meta?: Meta | null } | null;
  /** The child's own `state_update`, once more; from a v1 agent only here. */
  state?: StateUpdate | null;
  /** Where it works; `null` or never sent: where its parent does. */
  cwd?: string | null;
  additionalDirectories?: string[] | null;
  _meta?: Meta | null;
}

/**
 * A message between two sessions, such as the task of a subagent, in the transcript of the one that
 * this update is for. The first one with an id makes an entry; later ones patch it.
 */
export interface SessionMessageUpdate {
  sessionUpdate: "session_message";
  messageId: string;
  senderSessionId?: string | null;
  recipientSessionId?: string | null;
  /** On an incoming message: its `messageId` in the sender's transcript. */
  senderMessageId?: string | null;
  /** On an outgoing message: its `messageId` in the recipient's transcript. */
  recipientMessageId?: string | null;
  content?: ContentBlock[] | null;
  _meta?: Meta | null;
}

/** One more block of a message between two sessions. */
export interface SessionMessageChunk {
  sessionUpdate: "session_message_chunk";
  messageId: string;
  content: ContentBlock;
  _meta?: Meta | null;
}

/** How much a notice matters. Unknown values are shown as a plain notice. */
export type NoticeSeverity = "info" | "warning" | "error" | string;

/**
 * Something the user should see that is not part of the conversation (ACP "Session Notices"): an
 * integration that is not there, a fallback, what a hook says. It has no id and no end; whether it
 * stays or can be closed is the client's choice. Not replayed.
 */
export interface NoticeUpdate {
  sessionUpdate: "notice";
  severity: NoticeSeverity;
  /** Plain text that can stand alone. */
  title: string;
  /** Plain text with more detail. */
  description?: string | null;
  _meta?: Meta | null;
}

/** Unknown values are shown as they are, without a meaning. */
export type CompactionStatus = "in_progress" | "completed" | "failed" | "cancelled" | string;

/**
 * The agent compacts its context (ACP "Session Compaction"). The first update with an id makes an
 * entry at that place of the conversation; later ones and `compaction_summary_chunk`s change it.
 * A patch: a field left out stays, `null` clears it (`status`: back to `"in_progress"`).
 */
export interface CompactionUpdate {
  sessionUpdate: "compaction_update";
  compactionId: string;
  status?: CompactionStatus | null;
  /** What was kept, for the user to read; replaces what came before, chunks included. */
  summary?: ContentBlock[] | null;
  error?: string | null;
  _meta?: Meta | null;
}

/** One more block of a compaction's summary. */
export interface CompactionSummaryChunk {
  sessionUpdate: "compaction_summary_chunk";
  compactionId: string;
  content: ContentBlock;
  _meta?: Meta | null;
}

export interface SessionUpdateNotification {
  sessionId: string;
  update: SessionUpdate;
  _meta?: Meta | null;
}

// -----------------------------------------------------------------------------
// Quota status (`quota/status`, `quota/status_update`; **UNSTABLE**, same shape in v1 and v2)
// -----------------------------------------------------------------------------

/** Whether a quota pool can be used now. Treat unknown values as `"unavailable"`. */
export type QuotaPoolState = "available" | "exhausted" | "unavailable" | string;

/** How close a quota meter is to its limit. */
export type QuotaMeterStatus = "ok" | "warning" | "exceeded" | string;

/** One measurement of a quota pool (a 5-hour window, a weekly window, a balance, a spend cap). */
export interface QuotaMeter {
  meterId: string;
  label?: string | null;
  /** 0 to 100; can be above 100 when the provider reports usage over the limit. */
  usedPercent?: number | null;
  used?: number | null;
  limit?: number | null;
  remaining?: number | null;
  unit?: string | null;
  /** ISO 8601 duration of the window, e.g. `PT5H`. */
  window?: string | null;
  /** RFC 3339 timestamp of the next reset. */
  resetsAt?: string | null;
  status?: QuotaMeterStatus | null;
  _meta?: Meta | null;
}

/** An allowance usage counts against (a plan allowance, a per-model allowance, credits). */
export interface QuotaPool {
  poolId: string;
  label?: string | null;
  description?: string | null;
  state?: QuotaPoolState | null;
  /**
   * The page where the user sees or manages this pool's usage. It is the agent's content: open
   * it only when the user asks, and only if it is a web link (`quotaPoolUrl`).
   */
  url?: string | null;
  meters: QuotaMeter[];
  _meta?: Meta | null;
}

/** Parameters of `quota/status` (agent method; needs `capabilities.quota`). */
export interface QuotaStatusRequest {
  _meta?: Meta | null;
}

/** Result of `quota/status`: a full snapshot replacing the one the client holds. */
export interface QuotaStatusResponse {
  pools: QuotaPool[];
  _meta?: Meta | null;
}

/** Parameters of the `quota/status_update` notification: a full snapshot, like the response. */
export interface QuotaStatusUpdateNotification {
  pools: QuotaPool[];
  _meta?: Meta | null;
}

/** `data` of a `QUOTA_EXCEEDED` (-32003) error; every field is optional. */
export interface QuotaExceededErrorData {
  poolId?: string | null;
  meterId?: string | null;
  resetsAt?: string | null;
  _meta?: Meta | null;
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

/**
 * The ACP work an MCP request belongs to, as far as the agent said (`mcp/message`; the BYOK agent
 * always does). A statement of the agent, not a credential.
 */
export interface McpRequestContext {
  /** The session, or the subagent's. */
  sessionId?: string;
  /** The tool call in that session; never without `sessionId`. */
  toolCallId?: string;
}

/** Minimal MCP JSON-RPC handler interface (compatible with `formcad/mcp`'s `createMcpHandler()`). */
export interface McpHandlerLike {
  handleRequest(
    req: {
      jsonrpc: "2.0";
      id?: string | number | null;
      method: string;
      params?: Record<string, unknown>;
    },
    context?: McpRequestContext,
  ): Promise<{
    jsonrpc: "2.0";
    id: string | number | null;
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
  } | null>;
}

/**
 * JSON-RPC error code for a request cancelled with `$/cancel_request`. A `session/prompt`
 * withdrawn before the agent inserted it fails with this code.
 */
export const REQUEST_CANCELLED = -32800;

/** **UNSTABLE**: a quota limit was reached; `data` is a `QuotaExceededErrorData`. */
export const QUOTA_EXCEEDED = -32003;

/** **UNSTABLE**: the receiver (or a service it depends on) is at capacity; a later try can work. */
export const OVERLOADED = -32004;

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
