import type { AcpTransport, JsonRpcId, JsonRpcMessage } from "./protocol.js";
import { startsToolCall } from "./v1-tool-calls.js";

/**
 * Bidirectional ACP v1 <-> v2 JSON-RPC message adapter for `AcpTransport`.
 *
 * `AcpClient` speaks ACP v2 (`PROTOCOL_VERSION = 2`). Many existing ACP agents
 * still speak ACP v1. This adapter inspects the agent's `initialize` response:
 * - Real ACP v2 agents (`protocolVersion === 2` with v2's required `info` field)
 *   switch the transport to zero-overhead pass-through.
 * - ACP v1 agents (`protocolVersion === 1`, or v1-shaped servers that echo `2`
 *   with `agentInfo`/`agentCapabilities` and no `info`) are translated in place
 *   so `AcpClient` sees a spec-compliant ACP v2 connection.
 */

type RequestId = JsonRpcId | null;
type JsonRecord = Record<string, unknown>;

interface WireMessage extends JsonRecord {
  jsonrpc?: string;
  id?: RequestId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

type InFlightRequest =
  | {
      kind: "initialize";
      /** The request as the client wrote it, sent again if the agent rejects the v1 fields. */
      withoutV1Fields?: JsonRpcMessage;
    }
  | { kind: "session_new" }
  | { kind: "session_resume"; sessionId: string; method: "session/load" | "session/resume"; replay: boolean }
  | { kind: "session_fork" }
  | { kind: "session_options" }
  | {
      kind: "set_config_option";
      sessionId: string;
      configId: string;
      value: unknown;
      translatedFrom?: "model" | "mode";
    }
  | { kind: "prompt"; sessionId: string; turnSeq: number };

interface SessionState {
  configOptions: JsonRecord[];
  activePromptId: RequestId | null;
  /** The client has cancelled the running turn. */
  isCancelled: boolean;
  /** Of a subagent, which has no prompt: its parent said that it works. */
  isWorking: boolean;
  turnSeq: number;
  /** Counts the messages of an agent that sends no message ids; see `speaker`. */
  messageSeq: number;
  /** Who the last chunk was from; `null` when the next chunk starts a new message anyway. */
  speaker: "user" | "agent" | null;
}

/** Updates that repeat a session's past during `session/load`; the others say how it is now. */
const HISTORY_UPDATES: ReadonlySet<unknown> = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "compaction_update",
  "compaction_summary_chunk",
  "session_message",
  "session_message_chunk",
]);

const V1_MODEL_CONFIG_ID = "__v1_model__";
const V1_MODE_CONFIG_ID = "__v1_mode__";

/**
 * Whether `configId` is one of the config options this layer makes up from a v1 agent's `models`
 * / `modes`. The agent does not know them: they are set with `session/set_config_option`
 * (translated to `session/set_model` / `session/set_mode`), never sent in a setup request.
 */
export function isV1ModelOrModeConfigId(configId: string): boolean {
  return configId === V1_MODEL_CONFIG_ID || configId === V1_MODE_CONFIG_ID;
}

const isRecord = (value: unknown): value is JsonRecord =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Extracts a concise human-readable message from a JSON-RPC error object. */
export function formatRpcErrorDetail(message: string, data: unknown): string {
  const base = message.trim() || "Agent error";
  let detail: string | null = null;
  if (typeof data === "string" && data.trim()) {
    detail = data.trim();
  } else if (isRecord(data)) {
    for (const key of ["details", "message", "error"]) {
      const candidate = data[key];
      if (typeof candidate === "string" && candidate.trim()) {
        detail = candidate.trim();
        break;
      }
    }
  }
  if (!detail || detail === base) return base;
  return detail.includes(base) ? detail : `${base}: ${detail}`;
}

/**
 * True when an `initialize` result came from an ACP v1 agent, including v1
 * servers that echo `protocolVersion: 2` while sending v1's `agentInfo` /
 * `agentCapabilities` instead of v2's required `info`.
 */
export function isV1InitializeResult(result: unknown): result is JsonRecord {
  if (!isRecord(result)) return false;
  if (result.protocolVersion === 1) return true;
  if (
    result.protocolVersion === 2 &&
    !isRecord(result.info) &&
    (isRecord(result.agentInfo) || isRecord(result.agentCapabilities))
  ) {
    return true;
  }
  return false;
}

function normalizeImplementation(raw: unknown): JsonRecord {
  const src = isRecord(raw) ? raw : {};
  const name = typeof src.name === "string" && src.name ? src.name : "agent";
  const version = typeof src.version === "string" && src.version ? src.version : "0.0.0";
  return {
    name,
    version,
    ...(typeof src.title === "string" ? { title: src.title } : {}),
  };
}

function hasAntigravitySystemPromptAppend(agentCapabilities: unknown): boolean {
  if (!isRecord(agentCapabilities)) return false;
  const meta = agentCapabilities._meta;
  if (!isRecord(meta)) return false;
  const ag = meta.antigravity;
  if (!isRecord(ag)) return false;
  const sp = ag.systemPrompt;
  return isRecord(sp) && sp.append === true;
}

function toCapabilityMarker(value: unknown): JsonRecord | undefined {
  if (value === true) return {};
  if (isRecord(value)) return value;
  return undefined;
}

function normalizePromptCapabilities(raw: unknown): JsonRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const image = toCapabilityMarker(raw.image);
  const audio = toCapabilityMarker(raw.audio);
  const embeddedContext = toCapabilityMarker(raw.embeddedContext);
  const skill = toCapabilityMarker(raw.skill);
  const out: JsonRecord = {
    ...(image ? { image } : {}),
    ...(audio ? { audio } : {}),
    ...(embeddedContext ? { embeddedContext } : {}),
    ...(skill ? { skill } : {}),
    ...(isRecord(raw._meta) ? { _meta: raw._meta } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeMcpCapabilities(value: unknown): JsonRecord {
  const raw = isRecord(value) ? value : {};
  // Every v1 agent has to take stdio servers, so v1 has no capability for them.
  const stdio = toCapabilityMarker(raw.stdio) ?? {};
  const http = toCapabilityMarker(raw.http);
  const acp = toCapabilityMarker(raw.acp);
  return {
    stdio,
    ...(http ? { http } : {}),
    ...(acp ? { acp } : {}),
    ...(isRecord(raw._meta) ? { _meta: raw._meta } : {}),
  };
}

function normalizeInitializeResult(result: JsonRecord, antigravitySystemPrompt: boolean): JsonRecord {
  const caps = isRecord(result.agentCapabilities)
    ? result.agentCapabilities
    : isRecord(result.capabilities)
      ? result.capabilities
      : {};
  const sessionCaps = isRecord(caps.sessionCapabilities)
    ? caps.sessionCapabilities
    : isRecord(caps.session_capabilities)
      ? caps.session_capabilities
      : {};
  const promptCaps = normalizePromptCapabilities(caps.promptCapabilities ?? caps.prompt_capabilities);
  const mcpCaps = normalizeMcpCapabilities(caps.mcpCapabilities ?? caps.mcp_capabilities);

  const systemPromptCap = isRecord(sessionCaps.systemPrompt)
    ? sessionCaps.systemPrompt
    : antigravitySystemPrompt
      ? {}
      : undefined;

  const session: JsonRecord = {
    ...(promptCaps ? { prompt: promptCaps } : {}),
    mcp: mcpCaps,
    ...(isRecord(sessionCaps.fork) ? { fork: sessionCaps.fork } : {}),
    ...(isRecord(sessionCaps.delete) ? { delete: sessionCaps.delete } : {}),
    ...(isRecord(sessionCaps.archive) ? { archive: sessionCaps.archive } : {}),
    ...(isRecord(sessionCaps.status) ? { status: sessionCaps.status } : {}),
    ...(isRecord(sessionCaps.options) ? { options: sessionCaps.options } : {}),
    ...(isRecord(sessionCaps.title) ? { title: sessionCaps.title } : {}),
    ...(isRecord(sessionCaps.additionalDirectories)
      ? { additionalDirectories: sessionCaps.additionalDirectories }
      : {}),
    ...(systemPromptCap ? { systemPrompt: systemPromptCap } : {}),
  };

  // `auth.status` and `quota` have the same shape in v1 and v2 (`auth/status` and `quota/status`
  // pass through unchanged); v1's `auth.logout` has no v2 counterpart (v2 advertises logout
  // with `authMethods`).
  const authStatus = isRecord(caps.auth) && isRecord(caps.auth.status) ? caps.auth.status : undefined;

  const capabilities: JsonRecord = {
    session,
    ...(authStatus ? { auth: { status: authStatus } } : {}),
    ...(isRecord(caps.quota) ? { quota: caps.quota } : {}),
    ...(isRecord(caps._meta) ? { _meta: caps._meta } : {}),
  };

  const authMethods = Array.isArray(result.authMethods)
    ? result.authMethods.filter(isRecord).map((method) => {
        const methodId =
          typeof method.methodId === "string" ? method.methodId : typeof method.id === "string" ? method.id : "default";
        const name = typeof method.name === "string" && method.name ? method.name : methodId;
        const type = method.type === "terminal" ? "terminal" : "agent";
        // What a terminal login adds to the agent's command. v1 has `env` as an object.
        const args = type === "terminal" && Array.isArray(method.args) ? method.args : undefined;
        const env =
          type === "terminal" && isRecord(method.env)
            ? Object.entries(method.env).map(([name, value]) => ({ name, value }))
            : undefined;
        return {
          type,
          methodId,
          name,
          ...(typeof method.description === "string" ? { description: method.description } : {}),
          ...(args ? { args } : {}),
          ...(env ? { env } : {}),
          ...(isRecord(method._meta) ? { _meta: method._meta } : {}),
        };
      })
    : undefined;

  return {
    protocolVersion: 2,
    info: normalizeImplementation(result.info ?? result.agentInfo),
    capabilities,
    ...(authMethods ? { authMethods } : {}),
    ...(isRecord(result._meta) ? { _meta: result._meta } : {}),
  };
}

function normalizeSelectOptions(options: unknown): JsonRecord[] | null {
  if (!Array.isArray(options) || options.length === 0) return null;
  const normalized: JsonRecord[] = [];
  for (const entry of options) {
    if (!isRecord(entry)) continue;
    if (Array.isArray(entry.options)) {
      const groupId =
        [entry.group, entry.groupId, entry.id, entry.name].find((id) => typeof id === "string") ?? "group";
      const subOptions = entry.options
        .filter(isRecord)
        .filter((o) => typeof o.value === "string" && typeof o.name === "string")
        .map((o) => ({
          value: o.value,
          name: o.name,
          ...(typeof o.description === "string" ? { description: o.description } : {}),
        }));
      normalized.push({
        groupId,
        name: typeof entry.name === "string" ? entry.name : groupId,
        options: subOptions,
      });
    } else if (typeof entry.value === "string") {
      normalized.push({
        value: entry.value,
        name: typeof entry.name === "string" ? entry.name : entry.value,
        ...(typeof entry.description === "string" ? { description: entry.description } : {}),
      });
    }
  }
  return normalized.length > 0 ? normalized : null;
}

function normalizeConfigOptions(raw: unknown): JsonRecord[] {
  if (!Array.isArray(raw)) return [];
  const result: JsonRecord[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const configId =
      typeof entry.configId === "string" ? entry.configId : typeof entry.id === "string" ? entry.id : null;
    if (!configId) continue;
    const name = typeof entry.name === "string" ? entry.name : configId;
    const base: JsonRecord = {
      configId,
      name,
      ...(typeof entry.description === "string" ? { description: entry.description } : {}),
      ...(typeof entry.category === "string" ? { category: entry.category } : {}),
      ...(isRecord(entry._meta) ? { _meta: entry._meta } : {}),
    };
    if (entry.type === "boolean" && typeof entry.currentValue === "boolean") {
      result.push({ ...base, type: "boolean", currentValue: entry.currentValue });
    } else if ((entry.type === "select" || entry.type === undefined) && typeof entry.currentValue === "string") {
      const options = normalizeSelectOptions(entry.options);
      if (options) {
        result.push({
          ...base,
          type: "select",
          currentValue: entry.currentValue,
          options,
        });
      }
    }
  }
  return result;
}

/**
 * Combines native v1 `configOptions` (`id` -> `configId`) with synthetic select
 * options derived from v1's `models` / `modes` fields when no native option
 * covers that category.
 */
function normalizeSessionConfigOptions(result: JsonRecord): JsonRecord[] {
  const options = normalizeConfigOptions(result.configOptions);

  const hasModel = options.some((o) => o.category === "model");
  if (!hasModel && isRecord(result.models) && Array.isArray(result.models.availableModels)) {
    const choices = result.models.availableModels
      .filter(isRecord)
      .filter((m) => typeof m.modelId === "string")
      .map((m) => ({
        value: m.modelId as string,
        name: typeof m.name === "string" && m.name ? m.name : (m.modelId as string),
        ...(typeof m.description === "string" ? { description: m.description } : {}),
      }));
    if (choices.length > 0) {
      const currentValue =
        typeof result.models.currentModelId === "string" ? result.models.currentModelId : choices[0]!.value;
      options.push({
        configId: V1_MODEL_CONFIG_ID,
        name: "Model",
        category: "model",
        type: "select",
        currentValue,
        options: choices,
      });
    }
  }

  const hasMode = options.some((o) => o.category === "mode");
  if (!hasMode && isRecord(result.modes) && Array.isArray(result.modes.availableModes)) {
    const choices = result.modes.availableModes
      .filter(isRecord)
      .filter((m) => typeof m.id === "string")
      .map((m) => ({
        value: m.id as string,
        name: typeof m.name === "string" && m.name ? m.name : (m.id as string),
        ...(typeof m.description === "string" ? { description: m.description } : {}),
      }));
    if (choices.length > 0) {
      const currentValue =
        typeof result.modes.currentModeId === "string" ? result.modes.currentModeId : choices[0]!.value;
      options.push({
        configId: V1_MODE_CONFIG_ID,
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue,
        options: choices,
      });
    }
  }

  return options;
}

function normalizeAvailableCommands(raw: unknown): JsonRecord[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter(isRecord)
    .filter((cmd) => typeof cmd.name === "string" && typeof cmd.description === "string")
    .map((cmd) => {
      const type = typeof cmd.type === "string" ? cmd.type : "command";
      let input: JsonRecord | undefined;
      if (isRecord(cmd.input)) {
        if (typeof cmd.input.type === "string") {
          input = cmd.input;
        } else if (typeof cmd.input.hint === "string") {
          input = { type: "text", hint: cmd.input.hint };
        }
      }
      return {
        ...cmd,
        type,
        ...(input ? { input } : {}),
      };
    });
}

/** A tool call without its `null` fields: in v1 they change nothing, in v2 they clear the field. */
function withoutNulls(call: JsonRecord): JsonRecord {
  return Object.fromEntries(Object.entries(call).filter(([, value]) => value !== null));
}

function normalizeToolCallContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((item) => {
    if (!isRecord(item)) return item;
    // ACP v1 diff: { type: "diff", path, oldText?, newText } -> v2: { type: "diff", changes: [{ operation, path }] }
    // The texts stay next to it: they are the only place where the change itself is.
    if (item.type === "diff" && !Array.isArray(item.changes) && typeof item.path === "string") {
      return {
        type: "diff",
        changes: [
          {
            operation: item.oldText == null ? "add" : "modify",
            path: item.path,
          },
        ],
        ...(typeof item.newText === "string" ? { oldText: item.oldText ?? null, newText: item.newText } : {}),
        ...(isRecord(item._meta) ? { _meta: item._meta } : {}),
      };
    }
    return item;
  });
}

function normalizeUsage(raw: unknown): JsonRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens =
    typeof raw.inputTokens === "number" && Number.isInteger(raw.inputTokens) && raw.inputTokens >= 0
      ? raw.inputTokens
      : null;
  const outputTokens =
    typeof raw.outputTokens === "number" && Number.isInteger(raw.outputTokens) && raw.outputTokens >= 0
      ? raw.outputTokens
      : null;
  // Only the total is required; without it, input plus output is the total.
  const totalTokens =
    typeof raw.totalTokens === "number" && Number.isInteger(raw.totalTokens) && raw.totalTokens >= 0
      ? raw.totalTokens
      : inputTokens !== null && outputTokens !== null
        ? inputTokens + outputTokens
        : null;
  if (totalTokens === null) return undefined;
  return {
    ...(inputTokens !== null ? { inputTokens } : {}),
    ...(outputTokens !== null ? { outputTokens } : {}),
    totalTokens,
    ...(typeof raw.thoughtTokens === "number" && raw.thoughtTokens >= 0 ? { thoughtTokens: raw.thoughtTokens } : {}),
    ...(typeof raw.cachedReadTokens === "number" && raw.cachedReadTokens >= 0
      ? { cachedReadTokens: raw.cachedReadTokens }
      : {}),
    ...(typeof raw.cachedWriteTokens === "number" && raw.cachedWriteTokens >= 0
      ? { cachedWriteTokens: raw.cachedWriteTokens }
      : {}),
  };
}

function extractSystemPromptText(systemPrompt: JsonRecord): string {
  if (!Array.isArray(systemPrompt.content)) return "";
  return systemPrompt.content
    .filter(isRecord)
    .map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

function rewriteSessionSetupParamsForV1(
  params: JsonRecord,
  nativeSystemPrompt: boolean,
  antigravitySystemPrompt: boolean,
): JsonRecord {
  let out: JsonRecord = { ...params };

  if (Array.isArray(out.mcpServers)) {
    out.mcpServers = out.mcpServers.map((entry) => {
      if (!isRecord(entry)) return entry;
      // ACP v2 stdio servers carry `type: "stdio"`, while ACP v1 stdio servers are untagged.
      if (entry.type === "stdio") {
        const { type: _type, ...rest } = entry;
        return {
          ...rest,
          args: Array.isArray(rest.args) ? rest.args : [],
          env: Array.isArray(rest.env) ? rest.env : [],
        };
      }
      return entry;
    });
  }

  if (Array.isArray(out.configOptions)) {
    // Initial values: v1 has no `type: "id"` (a value ID has no `type`), and the options made up
    // here from v1's `models` / `modes` are unknown to the agent.
    out.configOptions = out.configOptions
      .filter(
        (entry) => !isRecord(entry) || (entry.configId !== V1_MODEL_CONFIG_ID && entry.configId !== V1_MODE_CONFIG_ID),
      )
      .map((entry) => {
        if (!isRecord(entry) || entry.type !== "id") return entry;
        const { type: _type, ...rest } = entry;
        return rest;
      });
  }

  if (isRecord(out.systemPrompt) && !nativeSystemPrompt) {
    const { systemPrompt, ...rest } = out;
    out = rest;
    if (antigravitySystemPrompt) {
      const text = extractSystemPromptText(systemPrompt);
      if (text) {
        const existingMeta = isRecord(out._meta) ? out._meta : {};
        const existingAg = isRecord(existingMeta.antigravity) ? existingMeta.antigravity : {};
        out = {
          ...out,
          _meta: {
            ...existingMeta,
            antigravity: {
              ...existingAg,
              systemPrompt: { append: text },
            },
          },
        };
      }
    }
  }

  return out;
}

/**
 * A capability object of the same shape in v1 and v2: present (even `{}`) or not, with the
 * sub-capabilities of `keys` that are set (`{}` or an object).
 */
function capabilityMarkers(raw: unknown, keys: string[]): JsonRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const out: JsonRecord = {};
  for (const key of keys) {
    const marker = toCapabilityMarker(raw[key]);
    if (marker) out[key] = marker;
  }
  if (isRecord(raw._meta)) out._meta = raw._meta;
  return out;
}

/**
 * Maps the client's v2 `initialize` `capabilities` to v1's `clientCapabilities`, field by field:
 * - `elicitation` (`form`, `url`) and `session.promptSuggestions` have the same shape in v1;
 * - v2's `auth.terminal` marker is v1's `auth.terminal: true`;
 * - `fs` and `terminal` (client file system and terminal methods) do not exist in v2, and
 *   `AcpClient` answers neither: always `false`;
 * - `session.tokenUsage` is always advertised: v2 has no capability for `token_usage` updates
 *   (a v2 client handles or ignores them), and a v1 agent sends them only to a client that asks;
 * - `session.configOptions.boolean` too: v2 has on/off options without a capability, and a v1 agent
 *   offers them only to a client that names it;
 * - `session.notices` and `session.compaction` too: v2 sends `notice` and `compaction_update` without
 *   a capability, and a v1 agent puts them into its messages as text for a client that names neither;
 * - `subagents` too: v2 shows subagents as child sessions without a capability, and a v1 agent mixes
 *   their tool calls into the session's own for a client that doesn't name it;
 * - `session.commands` has no v1 counterpart and is left out; `_meta` passes through.
 */
export function toV1ClientCapabilities(capabilities: unknown): JsonRecord {
  const caps = isRecord(capabilities) ? capabilities : {};
  const out: JsonRecord = {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    subagents: {},
  };
  if (isRecord(caps.auth)) {
    out.auth = {
      terminal: toCapabilityMarker(caps.auth.terminal) !== undefined,
      ...(isRecord(caps.auth._meta) ? { _meta: caps.auth._meta } : {}),
    };
  }
  const elicitation = capabilityMarkers(caps.elicitation, ["form", "url"]);
  if (elicitation) out.elicitation = elicitation;
  const session = { tokenUsage: {}, configOptions: { boolean: {} }, notices: {}, compaction: {} };
  if (isRecord(caps.session)) {
    const promptSuggestions = capabilityMarkers(caps.session.promptSuggestions, ["image", "audio", "embeddedContext"]);
    out.session = {
      ...session,
      ...(promptSuggestions ? { promptSuggestions } : {}),
      ...(isRecord(caps.session._meta) ? { _meta: caps.session._meta } : {}),
    };
  } else {
    out.session = session;
  }
  if (isRecord(caps._meta)) out._meta = caps._meta;
  return out;
}

/**
 * `initialize` params that both versions understand: the agent's version is unknown until it
 * answers, so v1's `clientCapabilities` and `clientInfo` go along with v2's `capabilities` and
 * `info` (v2 receivers must ignore fields they do not know; a v1 agent reads only its own). An
 * agent that rejects them anyway (`-32602` / `-32600`) gets the request again without them.
 */
function withV1InitializeParams(params: JsonRecord): JsonRecord {
  return {
    ...params,
    ...(params.clientCapabilities === undefined
      ? { clientCapabilities: toV1ClientCapabilities(params.capabilities) }
      : {}),
    ...(params.clientInfo === undefined && isRecord(params.info) ? { clientInfo: params.info } : {}),
  };
}

/**
 * Wraps any `AcpTransport` as an ACP v2 `AcpTransport` with transparent ACP v1
 * fallback. Real ACP v2 agents pass straight through untouched after `initialize`.
 */
export function wrapV1CompatTransport(inner: AcpTransport): AcpTransport {
  let mode: "pending" | "v1" | "v2" = "pending";
  let supportsClose = false;
  let supportsLoad = false;
  let supportsResume = false;
  let nativeSystemPrompt = false;
  let antigravitySystemPrompt = false;
  let promptSeq = 0;
  /** Of the message ids made up here: a session may go on over a new connection, which counts anew. */
  const idPrefix = `v1-${Math.random().toString(16).slice(2, 10).padEnd(8, "0")}`;
  let closed = false;

  const inFlight = new Map<RequestId, InFlightRequest>();
  const sessions = new Map<string, SessionState>();
  /** Sessions being loaded for a client that did not ask for the history. */
  const loadingSilently = new Set<string>();
  const listeners = new Set<(message: JsonRpcMessage) => void>();
  const outQueue: JsonRpcMessage[] = [];
  let flushing = false;
  /** The agent's permission requests and elicitations the client has not answered, and their sessions. */
  const openQuestions = new Map<RequestId, unknown>();

  const getSession = (sessionId: string): SessionState => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        configOptions: [],
        activePromptId: null,
        isCancelled: false,
        isWorking: false,
        turnSeq: 0,
        messageSeq: 0,
        speaker: null,
      };
      sessions.set(sessionId, state);
    }
    return state;
  };

  const enqueueToClient = (message: WireMessage) => {
    if (closed) return;
    outQueue.push(message as unknown as JsonRpcMessage);
    if (!flushing) {
      flushing = true;
      queueMicrotask(() => {
        flushing = false;
        while (!closed && outQueue.length > 0) {
          const next = outQueue.shift()!;
          for (const cb of listeners) cb(next);
        }
      });
    }
  };

  /** The parents of the subagents' sessions, by the subagent's session id. */
  const parents = new Map<string, string>();
  /** `sessionId` and the sessions above it. */
  const lineage = (sessionId: string): string[] => {
    const line = [sessionId];
    for (let up = parents.get(sessionId); up !== undefined && !line.includes(up); up = parents.get(up)) line.push(up);
    return line;
  };

  const questionsOf = (sessionId: unknown) =>
    [...openQuestions].filter(([, session]) => session === sessionId).map(([requestId]) => requestId);

  /**
   * Withdraws what the agent has asked and is still open, as a v2 agent does by itself. The client then
   * answers `cancelled`, which a v1 agent may wait for.
   */
  const withdrawQuestions = (requestIds: RequestId[]) => {
    for (const requestId of requestIds) {
      if (!openQuestions.delete(requestId)) continue;
      enqueueToClient({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId } });
    }
  };

  function handleIncoming(raw: JsonRpcMessage) {
    if (mode === "v2") {
      if (outQueue.length === 0 && !flushing) {
        for (const cb of listeners) cb(raw);
      } else {
        enqueueToClient(raw as unknown as WireMessage);
      }
      return;
    }

    const msg = raw as unknown as WireMessage;
    const hasId = msg.id !== undefined;
    const hasMethod = typeof msg.method === "string";

    // JSON-RPC response from agent
    if (hasId && !hasMethod) {
      const req = inFlight.get(msg.id!);
      if (!req) {
        enqueueToClient(msg);
        return;
      }
      inFlight.delete(msg.id!);

      if (req.kind === "initialize") {
        if ("error" in msg && msg.error !== undefined) {
          const code = isRecord(msg.error) ? msg.error.code : undefined;
          const retry = req.withoutV1Fields;
          if (retry && (code === -32602 || code === -32600)) {
            // A strict v2 agent refusing the v1 fields: ask again as the client wrote it.
            inFlight.set(msg.id!, { kind: "initialize" });
            Promise.resolve(inner.send(retry)).catch(() => {
              inFlight.delete(msg.id!);
              enqueueToClient(msg);
            });
            return;
          }
          enqueueToClient(msg);
          return;
        }
        if ("result" in msg && isV1InitializeResult(msg.result)) {
          mode = "v1";
          const agentCaps = msg.result.agentCapabilities ?? msg.result.capabilities;
          antigravitySystemPrompt = hasAntigravitySystemPromptAppend(agentCaps);
          const sessionCaps = isRecord(agentCaps)
            ? (agentCaps.sessionCapabilities ?? agentCaps.session_capabilities)
            : undefined;
          supportsClose = isRecord(sessionCaps) && Boolean(sessionCaps.close);
          supportsLoad = isRecord(agentCaps) && (agentCaps.loadSession ?? agentCaps.load_session) === true;
          supportsResume = isRecord(sessionCaps) && toCapabilityMarker(sessionCaps.resume) !== undefined;
          nativeSystemPrompt = isRecord(sessionCaps) && isRecord(sessionCaps.systemPrompt);
          enqueueToClient({
            jsonrpc: "2.0",
            id: msg.id,
            result: normalizeInitializeResult(msg.result, antigravitySystemPrompt),
          });
          return;
        }
        mode = "v2";
        inFlight.clear();
        enqueueToClient(msg);
        return;
      }

      if (req.kind === "prompt") {
        const session = getSession(req.sessionId);
        if (session.activePromptId === msg.id) session.activePromptId = null;
        withdrawQuestions(questionsOf(req.sessionId));

        // Some agents end a cancelled turn with an error.
        if (isRecord(msg.error) && !session.isCancelled) {
          const code = typeof msg.error.code === "number" ? msg.error.code : -32603;
          const rawMessage = typeof msg.error.message === "string" ? msg.error.message : "Agent error";
          enqueueToClient({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: req.sessionId,
              update: {
                sessionUpdate: "state_update",
                state: "idle",
                stopReason: "error",
                error: {
                  code,
                  message: formatRpcErrorDetail(rawMessage, msg.error.data),
                  ...(msg.error.data !== undefined ? { data: msg.error.data } : {}),
                },
              },
            },
          });
          return;
        }

        const result = isRecord(msg.result) ? msg.result : {};
        const stopReason =
          typeof result.stopReason === "string"
            ? result.stopReason
            : msg.error !== undefined
              ? "cancelled"
              : "end_turn";
        const usage = normalizeUsage(result.usage);
        enqueueToClient({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: req.sessionId,
            update: {
              sessionUpdate: "state_update",
              state: "idle",
              stopReason,
              ...(usage ? { usage } : {}),
            },
          },
        });
        return;
      }

      if (req.kind === "session_resume") loadingSilently.delete(req.sessionId);

      if ("error" in msg && msg.error !== undefined) {
        const unknown = req.kind === "session_resume" && isRecord(msg.error) && msg.error.code === -32601;
        enqueueToClient(
          unknown && !supportsLoad && !supportsResume
            ? {
                ...msg,
                error: { code: -32601, message: "This agent cannot resume a session (session/load, session/resume)" },
              }
            : msg,
        );
        return;
      }

      const result = isRecord(msg.result) ? msg.result : {};

      if (req.kind === "session_resume" && req.method === "session/load" && req.replay) {
        // What a v2 agent sends after a replay: its end, for the subagents too, and that no turn is running.
        for (const child of parents.keys()) {
          if (!lineage(child).includes(req.sessionId)) continue;
          Object.assign(getSession(child), { speaker: null, isWorking: false });
          const params = { sessionId: child, update: { sessionUpdate: "replay_complete" } };
          enqueueToClient({ jsonrpc: "2.0", method: "session/update", params });
        }
        for (const update of [{ sessionUpdate: "replay_complete" }, { sessionUpdate: "state_update", state: "idle" }]) {
          enqueueToClient({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.sessionId, update } });
        }
      }

      if (req.kind === "session_new" || req.kind === "session_resume" || req.kind === "session_fork") {
        const sessionId =
          req.kind === "session_resume" ? req.sessionId : typeof result.sessionId === "string" ? result.sessionId : "";
        const configOptions = normalizeSessionConfigOptions(result);
        const availableCommands = normalizeAvailableCommands(result.availableCommands);
        if (sessionId) {
          getSession(sessionId).configOptions = configOptions;
        }
        enqueueToClient({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            ...(req.kind !== "session_resume" ? { sessionId } : {}),
            configOptions,
            ...(availableCommands ? { availableCommands } : {}),
            ...(isRecord(result._meta) ? { _meta: result._meta } : {}),
          },
        });
        return;
      }

      if (req.kind === "session_options") {
        // Same shapes as a setup response (`id` -> `configId`, `modes` as a select option).
        const availableCommands = normalizeAvailableCommands(result.availableCommands);
        enqueueToClient({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            configOptions: normalizeSessionConfigOptions(result),
            ...(availableCommands ? { availableCommands } : {}),
            ...(isRecord(result._meta) ? { _meta: result._meta } : {}),
          },
        });
        return;
      }

      if (req.kind === "set_config_option") {
        const session = getSession(req.sessionId);
        if (req.translatedFrom === "model" || req.translatedFrom === "mode") {
          session.configOptions = session.configOptions.map((opt) =>
            opt.configId === req.configId ? { ...opt, currentValue: req.value } : opt,
          );
          enqueueToClient({
            jsonrpc: "2.0",
            id: msg.id,
            result: { configOptions: session.configOptions },
          });
          return;
        }
        const normalized = normalizeConfigOptions(result.configOptions);
        const synthetic = session.configOptions.filter(
          (opt) =>
            (opt.configId === V1_MODEL_CONFIG_ID && !normalized.some((n) => n.category === "model")) ||
            (opt.configId === V1_MODE_CONFIG_ID && !normalized.some((n) => n.category === "mode")),
        );
        session.configOptions = [...normalized, ...synthetic];
        enqueueToClient({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            configOptions: session.configOptions,
            ...(isRecord(result._meta) ? { _meta: result._meta } : {}),
          },
        });
        return;
      }

      enqueueToClient(msg);
      return;
    }

    // JSON-RPC notification from agent
    if (!hasId && hasMethod) {
      if (
        msg.method === "session/update" &&
        isRecord(msg.params) &&
        typeof msg.params.sessionId === "string" &&
        isRecord(msg.params.update)
      ) {
        const sessionId = msg.params.sessionId;
        const session = getSession(sessionId);
        const update = msg.params.update;
        const kind = update.sessionUpdate;
        const past = lineage(sessionId).some((id) => loadingSilently.has(id));
        if (past && (HISTORY_UPDATES.has(kind) || (kind === "config_option_update" && parents.has(sessionId)))) return;

        if (kind === "session_message" || kind === "session_message_chunk") session.speaker = null;

        if (kind === "subagent_update" && typeof update.sessionId === "string") {
          const child = update.sessionId;
          if (!parents.has(child) && child !== sessionId) {
            parents.set(child, sessionId);
            session.speaker = null; // what the parent says next comes behind it
          }
          // Of the past, only that there is this subagent.
          const { capabilities: _, state: __, ...known } = update;
          enqueueToClient(past ? { ...msg, params: { ...msg.params, update: known } } : msg);
          // A v2 agent withdraws by itself what the cancelled work had asked.
          const { state } = update;
          if (!past && isRecord(state)) {
            const work = getSession(child);
            work.isWorking = state.state === "running" || state.state === "requires_action";
            if (state.state === "idle") {
              work.isCancelled = false;
              if (state.stopReason === "cancelled") withdrawQuestions(questionsOf(child));
            }
          }
          return;
        }

        if (kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "user_message_chunk") {
          // Without message ids a new message starts after a tool call and when the speaker changes.
          const speaker = kind === "user_message_chunk" ? "user" : "agent";
          if (session.speaker !== speaker) {
            session.speaker = speaker;
            session.messageSeq++;
          }
          const messageId =
            typeof update.messageId === "string"
              ? update.messageId
              : `${idPrefix}-${kind}-${session.turnSeq}-${session.messageSeq}`;
          enqueueToClient({
            jsonrpc: "2.0",
            method: "session/update",
            params: { ...msg.params, update: { ...update, messageId } },
          });
          return;
        }

        if (kind === "tool_call" || kind === "tool_call_update") {
          if (kind === "tool_call") session.speaker = null;
          const call = withoutNulls(update);
          enqueueToClient({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              ...msg.params,
              update: (kind === "tool_call" ? startsToolCall : Object)({
                ...call,
                sessionUpdate: "tool_call_update",
                ...(call.content !== undefined ? { content: normalizeToolCallContent(call.content) } : {}),
              }),
            },
          });
          return;
        }

        if (kind === "plan") {
          enqueueToClient({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              ...msg.params,
              update: {
                sessionUpdate: "plan_update",
                plan: {
                  type: "items",
                  planId: "default",
                  entries: Array.isArray(update.entries) ? update.entries : [],
                },
                ...(isRecord(update._meta) ? { _meta: update._meta } : {}),
              },
            },
          });
          return;
        }

        if (kind === "available_commands_update") {
          enqueueToClient({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              ...msg.params,
              update: {
                ...update,
                availableCommands: normalizeAvailableCommands(update.availableCommands) ?? [],
              },
            },
          });
          return;
        }

        if (kind === "config_option_update") {
          const normalized = normalizeConfigOptions(update.configOptions);
          const synthetic = session.configOptions.filter(
            (opt) =>
              (opt.configId === V1_MODEL_CONFIG_ID && !normalized.some((n) => n.category === "model")) ||
              (opt.configId === V1_MODE_CONFIG_ID && !normalized.some((n) => n.category === "mode")),
          );
          session.configOptions = [...normalized, ...synthetic];
          enqueueToClient({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              ...msg.params,
              update: { ...update, configOptions: session.configOptions },
            },
          });
          return;
        }

        if (kind === "current_mode_update" && typeof update.currentModeId === "string") {
          const hasMode = session.configOptions.some((opt) => opt.category === "mode");
          if (!hasMode) return;
          session.configOptions = session.configOptions.map((opt) =>
            opt.category === "mode" ? { ...opt, currentValue: update.currentModeId } : opt,
          );
          enqueueToClient({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              ...msg.params,
              update: {
                sessionUpdate: "config_option_update",
                configOptions: session.configOptions,
              },
            },
          });
          return;
        }
      }

      enqueueToClient(msg);
      return;
    }

    // JSON-RPC request from agent -> client
    if (hasId && hasMethod) {
      const isPermission = msg.method === "session/request_permission";
      if ((isPermission || msg.method === "elicitation/create") && isRecord(msg.params)) {
        const { sessionId } = msg.params;
        const session = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
        if (session?.isCancelled && (session.activePromptId !== null || session.isWorking)) {
          // Asked before the agent has heard of the cancel: nobody needs to see it any more.
          const result = isPermission ? { outcome: { outcome: "cancelled" } } : { action: "cancel" };
          Promise.resolve(inner.send({ jsonrpc: "2.0", id: msg.id!, result } as unknown as JsonRpcMessage)).catch(
            () => {},
          );
          return;
        }
        openQuestions.set(msg.id!, sessionId);
      }
      if (isPermission && isRecord(msg.params)) {
        const params = msg.params;
        const toolCall = isRecord(params.toolCall) ? withoutNulls(params.toolCall) : null;
        const title =
          typeof params.title === "string" && params.title
            ? params.title
            : typeof toolCall?.title === "string" && toolCall.title
              ? toolCall.title
              : "Permission required";
        const subject =
          params.subject ??
          (toolCall && typeof toolCall.toolCallId === "string"
            ? {
                type: "tool_call",
                toolCall: {
                  ...toolCall,
                  ...(toolCall.content !== undefined ? { content: normalizeToolCallContent(toolCall.content) } : {}),
                },
              }
            : undefined);
        enqueueToClient({
          jsonrpc: "2.0",
          id: msg.id,
          method: msg.method,
          params: {
            sessionId: params.sessionId,
            title,
            ...(typeof params.description === "string" ? { description: params.description } : {}),
            ...(subject ? { subject } : {}),
            options: params.options,
            ...(isRecord(params._meta) ? { _meta: params._meta } : {}),
          },
        });
        return;
      }

      enqueueToClient(msg);
      return;
    }

    enqueueToClient(msg);
  }

  const unsubInnerMessage = inner.onMessage(handleIncoming);

  const wrapped: AcpTransport = {
    get ready() {
      return inner.ready;
    },

    async send(rawMessage: JsonRpcMessage): Promise<void> {
      if (mode === "v2") {
        await inner.send(rawMessage);
        return;
      }

      const msg = rawMessage as unknown as WireMessage;
      const hasId = msg.id !== undefined;
      const method = typeof msg.method === "string" ? msg.method : null;

      // Also a second time, of an agent known to speak v1
      if (hasId && method === "initialize") {
        inFlight.set(msg.id!, { kind: "initialize", withoutV1Fields: rawMessage });
        await inner.send({
          ...msg,
          params: withV1InitializeParams(isRecord(msg.params) ? msg.params : {}),
        } as unknown as JsonRpcMessage);
        return;
      }

      if (mode === "pending") {
        await inner.send(rawMessage);
        return;
      }

      // mode === "v1"
      if (hasId && !method) openQuestions.delete(msg.id!);
      if (method === "session/cancel" && !hasId) {
        const sessionId = isRecord(msg.params) ? msg.params.sessionId : undefined;
        const session = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
        if (session && (session.activePromptId !== null || session.isWorking)) session.isCancelled = true;
        // Not those of the next turn, which can have begun before this is sent.
        const questions = questionsOf(sessionId);
        await inner.send(rawMessage);
        withdrawQuestions(questions);
        return;
      }
      if (hasId && method) {
        const params = isRecord(msg.params) ? msg.params : {};

        if (method === "auth/login" || method === "auth/logout") {
          const v1Method = method === "auth/login" ? "authenticate" : "logout";
          await inner.send({ ...msg, method: v1Method } as unknown as JsonRpcMessage);
          return;
        }

        if (method === "session/new") {
          inFlight.set(msg.id!, { kind: "session_new" });
          await inner.send({
            ...msg,
            params: rewriteSessionSetupParamsForV1(params, nativeSystemPrompt, antigravitySystemPrompt),
          } as unknown as JsonRpcMessage);
          return;
        }

        if (method === "session/resume") {
          // v1 has two methods: `session/load` replays the conversation, `session/resume` does not.
          // Each has its own capability; an agent that names neither is asked to resume anyway.
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
          const { replayFrom, ...v1Params } = params;
          const replay = replayFrom != null;
          if (replay && (!isRecord(replayFrom) || replayFrom.type !== "start")) {
            enqueueToClient({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32602, message: "ACP v1 agents can only replay a session from its start" },
            });
            return;
          }
          const load = supportsLoad && (replay || !supportsResume);
          const v1Method = load ? "session/load" : "session/resume";
          inFlight.set(msg.id!, { kind: "session_resume", sessionId, method: v1Method, replay });
          if (load && !replay) loadingSilently.add(sessionId);
          await inner.send({
            ...msg,
            method: v1Method,
            // `session/load` requires `mcpServers`.
            params: rewriteSessionSetupParamsForV1(
              { mcpServers: [], ...v1Params },
              nativeSystemPrompt,
              antigravitySystemPrompt,
            ),
          } as unknown as JsonRpcMessage);
          return;
        }

        if (method === "session/fork") {
          inFlight.set(msg.id!, { kind: "session_fork" });
          await inner.send({
            ...msg,
            params: rewriteSessionSetupParamsForV1(params, nativeSystemPrompt, antigravitySystemPrompt),
          } as unknown as JsonRpcMessage);
          return;
        }

        if (method === "session/options") {
          // The request has the same shape in v1; only its result is translated.
          inFlight.set(msg.id!, { kind: "session_options" });
          await inner.send(rawMessage);
          return;
        }

        if (method === "session/set_config_option") {
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
          const configId = typeof params.configId === "string" ? params.configId : "";
          const value = params.value;

          if (configId === V1_MODEL_CONFIG_ID) {
            inFlight.set(msg.id!, {
              kind: "set_config_option",
              sessionId,
              configId,
              value,
              translatedFrom: "model",
            });
            await inner.send({
              jsonrpc: "2.0",
              id: msg.id!,
              method: "session/set_model",
              params: { sessionId, modelId: value },
            });
            return;
          }

          if (configId === V1_MODE_CONFIG_ID) {
            inFlight.set(msg.id!, {
              kind: "set_config_option",
              sessionId,
              configId,
              value,
              translatedFrom: "mode",
            });
            await inner.send({
              jsonrpc: "2.0",
              id: msg.id!,
              method: "session/set_mode",
              params: { sessionId, modeId: value },
            });
            return;
          }

          inFlight.set(msg.id!, {
            kind: "set_config_option",
            sessionId,
            configId,
            value,
          });
          // A value ID has no `type` in v1; any other value (`"boolean"`) needs it there too.
          const { type, ...untyped } = params;
          await inner.send({ ...msg, params: type === "id" ? untyped : params } as unknown as JsonRpcMessage);
          return;
        }

        if (method === "session/prompt") {
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
          if (params.delivery != null) {
            // v1 agents never advertise prompt delivery (RFD #1261): refuse it as an agent
            // would (-32602) instead of dropping it and silently changing its meaning.
            enqueueToClient({
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: -32602,
                message: "Prompt delivery is not supported by ACP v1 agents",
              },
            });
            return;
          }
          const session = getSession(sessionId);
          if (session.activePromptId !== null) {
            enqueueToClient({
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: -32601,
                message: "Steering is not supported by ACP v1 agents",
              },
            });
            return;
          }
          const turnSeq = ++promptSeq;
          session.turnSeq = turnSeq;
          session.activePromptId = msg.id!;
          session.isCancelled = false;
          inFlight.set(msg.id!, { kind: "prompt", sessionId, turnSeq });
          // Enqueue ack + running before forwarding so a fast/synchronous v1
          // response can never emit `idle` ahead of `running`.
          enqueueToClient({
            jsonrpc: "2.0",
            id: msg.id,
            result: { messageId: `${idPrefix}-prompt-${turnSeq}` },
          });
          enqueueToClient({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "state_update", state: "running" },
            },
          });
          const { idempotencyKey: _idempotencyKey, ...v1Params } = params;
          try {
            await inner.send({ ...msg, params: v1Params } as unknown as JsonRpcMessage);
          } catch (err) {
            // The client has its ack already, so only `idle` can still end the turn. Not when the
            // agent answered in spite of the error (e.g. a lost HTTP response): that ended it.
            if (inFlight.delete(msg.id!)) {
              session.activePromptId = null;
              enqueueToClient({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "error",
                    error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
                  },
                },
              });
            }
            throw err;
          }
          return;
        }

        if (method === "session/close" && !supportsClose) {
          // Closing ends the session's turn too, which this agent only knows as `session/cancel`.
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
          if (sessions.get(sessionId)?.activePromptId != null) {
            await wrapped.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          }
          enqueueToClient({ jsonrpc: "2.0", id: msg.id, result: {} });
          return;
        }
      }

      await inner.send(rawMessage);
    },

    onMessage(handler) {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },

    onClose: inner.onClose ? (handler) => inner.onClose!(handler) : undefined,

    close() {
      if (closed) return;
      closed = true;
      unsubInnerMessage();
      listeners.clear();
      outQueue.length = 0;
      inner.close();
    },
  };
  return wrapped;
}
