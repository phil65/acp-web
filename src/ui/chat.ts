import { createByokTransport, type ByokAcpAgentOptions } from "../byok-agent.js";
import type { AcpClient, AgentRequestContext, CollectedToolCall } from "../client.js";
import type { DecisionSource } from "../decisions.js";
import { MessageLog } from "../message-log.js";
import {
  AcpError,
  type AcpTransport,
  type AgentCapabilities,
  type AvailableCommand,
  type ContentBlock,
  type EmbeddedResourceContents,
  type FetchLike,
  type Implementation,
  type McpHandlerLike,
  type Meta,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type ToolCallUpdate,
} from "../protocol.js";
import {
  AcpSessionStore,
  RESOURCE_META_KEY,
  type AcpResumeOptions,
  type AcpSessionSnapshot,
  type AcpUiCompaction,
  type AcpUiMessage,
  type AcpUiNotice,
  type AcpUiResource,
  type AcpUiSubagent,
} from "../session-store.js";
import { createHttpSseTransport, createWebSocketTransport } from "../transports.js";
import { VERSION } from "../version.js";
import { formatTurnUsage, quotaPage, usageLine } from "./format.js";
import { createMarkdownView, type HighlightCode, type MarkdownRendererFactory, type MarkdownView } from "./markdown.js";
import {
  createPageToolServer,
  missingPromptArguments,
  readPageResource,
  renderPagePrompt,
  type PagePrompt,
  type PageResource,
  type PageTool,
} from "./page-tools.js";
import type { McpAppFrame } from "./mcp-app-frame.js";
import { AppServer, settleApp, type AppCall, type AppTool } from "./mcp-apps.js";
import { renderDiffView, type DiffRenderer } from "./diff.js";
import { followEnd, h } from "./dom.js";
import { createLazyHighlighter, type HighlightOptions } from "./highlight.js";
import type { GhostByokConnection, GhostChatText, GhostOptions } from "./ghost.js";
import {
  DEFAULT_PROVIDERS,
  bridgeSessionCwd,
  defaultBridgeCommand,
  defaultSettings,
  findPreset,
  keyRequired,
  loadSettings,
  probeBridge,
  replaceRetiredModel,
  saveChangedSettings,
  saveSettings,
  settingsReady,
  type AcpChatMode,
  type AcpChatSettings,
  type ProviderPreset,
  type SettingsStorage,
} from "./settings.js";
import { CHAT_CSS } from "./styles.js";
import { visibleText } from "./visible.js";
import type { VoiceCall, VoiceTranscript } from "./voice.js";

/** Renders a tool call's own content (e.g. a preview) into `element`, again on every update. */
export type ToolRenderer = (ctx: { toolCall: CollectedToolCall; element: HTMLElement; chat: AcpChat }) => void;

/** A composer toggle that attaches an image to the next message (e.g. a screenshot of a canvas). */
export interface ChatAttachment {
  label: string;
  title?: string;
  /** Returns the image as a `data:image/…;base64,…` URL, or nothing to attach. */
  capture(): string | null | undefined | Promise<string | null | undefined>;
}

/**
 * Page context sent as an ACP `resource` block (or as text with a notice, to an agent without
 * `embeddedContext`): `text`, or `blob` (bytes, or base64).
 */
export type ChatContextResource = { uri: string; name?: string; mimeType?: string } & (
  { text: string } | { blob: string | Uint8Array }
);

export interface AcpChatOptions {
  /** Header title. Default `"AI Agent"`. */
  title?: string;
  /** Small label next to the title; `null` hides it. Default `"acp-web"`. */
  badge?: string | null;
  /** Instructions for the agent: sent as the BYOK system prompt and as ACP `systemPrompt`. */
  systemPrompt?: string | (() => string);
  /** Page functions the agent may call (MCP tools of a built-in in-browser MCP server). */
  tools?: PageTool[];
  /**
   * Full MCP servers (`McpHandlerLike`, e.g. formcad's `createMcpHandler()`), by name, or a
   * function giving them (called before each connect). Served like the page tools: to the BYOK
   * agent directly, to other agents over ACP (`mcp/message`).
   */
  mcpServers?:
    Record<string, McpHandlerLike> | (() => Record<string, McpHandlerLike> | Promise<Record<string, McpHandlerLike>>);
  /** Name of the page tools' MCP server. Default `"page"`. */
  toolServerName?: string;
  /**
   * Prompt templates offered in the composer's `/` menu (with the agent's own commands), filled
   * in here and sent as the message; also MCP prompts of the page's MCP server.
   */
  prompts?: PagePrompt[];
  /**
   * Resources the user attaches to a message with `@` (sent as ACP `resource` blocks); also MCP
   * resources of the page's MCP server.
   */
  resources?: PageResource[];
  /**
   * Page context added to each message (e.g. what is selected): a string is added as text and
   * shown in the message; `{ uri, text | blob, mimeType }` is sent as a resource (see
   * `ChatContextResource`) and shown as a chip.
   */
  getContext?: () =>
    string | ChatContextResource | null | undefined | Promise<string | ChatContextResource | null | undefined>;
  /** Composer toggles that attach an image to the next message. */
  attachments?: ChatAttachment[];
  /**
   * Allow attaching images, PDFs, and text/code files in the composer via clipboard paste,
   * drag-and-drop, and an Attach button. Default `true`.
   */
  fileAttachments?: boolean;

  /** Connection modes offered in the settings. Default `["byok", "bridge", "http"]`. */
  modes?: AcpChatMode[];
  /** BYOK providers offered. Default `DEFAULT_PROVIDERS`. */
  providers?: ProviderPreset[];
  /** Settings of a first visit (merged over the defaults). */
  defaultSettings?: Partial<AcpChatSettings>;
  /** Where settings (API keys included) are kept. Default `localStorage`; `null`: not kept. */
  storage?: SettingsStorage | null;
  /** Storage key of the settings. Default `"acp-web:chat:v1"`. */
  storageKey?: string;
  /** App name sent to OpenRouter (`X-OpenRouter-Title`). Default: the title. */
  appName?: string;
  /**
   * App URL sent to OpenRouter (`HTTP-Referer`), which tells apps apart by it. Default: the page's
   * address without its query and hash (none for a page that isn't on `http(s)`).
   */
  appUrl?: string;
  /** `clientInfo` of the ACP connection. */
  clientInfo?: Implementation;
  /** More `createByokTransport` options (e.g. `maxSteps`, `temperature`). */
  byokOptions?: Partial<Omit<ByokAcpAgentOptions, "apiKey" | "model" | "baseUrl" | "provider" | "fetch">>;
  /**
   * Independent decision backend for `chat.store.client.decide()` (e.g. a local WebGPU provider from
   * `acp-web/decisions/local` or an OpenRouter `DecisionBackend`), separate from the chat's agent.
   */
  decisions?: DecisionSource;
  /** `_meta` of `session/new` (agent-specific options), by mode. */
  sessionMeta?: (mode: AcpChatMode) => Meta | undefined;
  /** The bridge command shown in the settings. */
  bridgeCommand?: (origin: string) => string;
  /** Runs before each connect (e.g. loading a WebAssembly module the tools need). */
  prepare?: () => void | Promise<void>;
  /** Your own transport for the settings (return nothing to use the built-in ones). */
  createTransport?: (settings: AcpChatSettings) => AcpTransport | undefined;
  /** `fetch` for BYOK and remote requests (tests, proxies). */
  fetch?: FetchLike;
  /**
   * Answers permission requests yourself; default: the chat asks the user. `context.signal` is
   * aborted when the agent no longer waits for the answer.
   */
  onPermissionRequest?: (
    params: RequestPermissionRequest,
    context: AgentRequestContext,
  ) => Promise<RequestPermissionResponse>;

  /** Empty-state text (or put your own into the `empty` slot). */
  emptyState?: { title?: string; description?: string };
  /** Prompts offered in the empty state. */
  starterPrompts?: { label: string; prompt: string }[];
  /** Composer placeholder. */
  placeholder?: string;
  /** Show a close button and start closed; `open()` / `close()` show and hide the chat. */
  closable?: boolean;
  /** With `closable`: start open. */
  open?: boolean;
  /** `"auto"` (default) follows `prefers-color-scheme`. */
  theme?: "auto" | "light" | "dark";
  /** More CSS for the shadow root (the `--acp-chat-*` properties cover colors and fonts). */
  styles?: string;
  /** Replaces the Markdown renderer (see `MarkdownRendererFactory`). */
  renderMarkdown?: MarkdownRendererFactory;
  /**
   * Code highlighting with `@pierre/highlights` (optional peer dependency): `true` or options.
   * Default off: nothing is loaded. Its core, themes and each language load when a code block in
   * that language first appears; until then, and for other languages, code is plain.
   */
  highlight?: boolean | HighlightOptions;
  /** Your own code highlighting for Markdown code blocks (trusted: returns escaped HTML); wins over `highlight`. */
  highlightCode?: HighlightCode;
  /** Replaces the built-in view of a tool call's `diff` content (file list and patch). */
  renderDiff?: DiffRenderer;
  /**
   * A button to talk with an agent that offers voice calls (agentpool's Codex agent). Default `true`;
   * nothing shows with other agents. The microphone is only asked for when the user clicks it.
   */
  voice?: boolean;
  /** Load images linked in the agent's Markdown. Default `false`. */
  allowRemoteImages?: boolean;
  /** Custom rendering for tool calls, by tool name (`"*"`: any tool). */
  toolRenderers?: Record<string, ToolRenderer>;
  /**
   * Ghost-text autocomplete in the composer (grey text continuing what the user types; Tab
   * accepts). Finish words locally, optionally extended by a model or your own function.
   * Default off: `acp-web/ui/ghost` is loaded only when this is set. The user turns it on or off in
   * the settings ("Suggest completions"); with `"byok"` (paid requests) it starts off.
   */
  ghost?: GhostOptions;
  /**
   * For developing: records the raw ACP messages and gives the header a "Log" button that shows them
   * (see `mountLog` too). Default `false`: nothing is recorded and nothing shows.
   */
  debug?: boolean;
}

/** Events the chat dispatches on its element (`bubbles`, `composed`). */
export interface AcpChatEventMap {
  "acp-message": CustomEvent<{ message: AcpUiMessage }>;
  /** `subagent`: the `sessionId` of the subagent that makes the call (`toolCallId` is unique per session). */
  "acp-tool-call": CustomEvent<{ toolCall: CollectedToolCall; subagent?: string }>;
  "acp-tool-result": CustomEvent<{ toolCall: CollectedToolCall; subagent?: string }>;
  "acp-turn-end": CustomEvent<{ message: AcpUiMessage; stopReason: string }>;
  "acp-error": CustomEvent<{ message: string }>;
  "acp-connect": CustomEvent<{ snapshot: AcpSessionSnapshot }>;
  "acp-tools-unavailable": CustomEvent<{ servers: string[]; agent: string }>;
  /** A page prompt was filled in and is being sent. */
  "acp-prompt-run": CustomEvent<{ name: string; arguments: Record<string, string>; content: ContentBlock[] }>;
  /** The user attached a page resource to the next message. */
  "acp-resource-attached": CustomEvent<{ resource: PageResource }>;
  /**
   * A resource (attached, or `getContext`'s) could not go to the agent as an embedded resource:
   * sent as text or an image instead, or `omitted` (bytes the agent can't take, a failed read).
   * Also an image (source `attachment`, without a `uri`) that the agent can't take: `omitted`.
   * A notice in the chat says so too.
   */
  "acp-context-fallback": CustomEvent<{
    uri: string;
    name: string;
    source: "resource" | "context" | "attachment";
    sentAs: "text" | "image" | "omitted";
    reason: string;
  }>;
  "acp-open": CustomEvent<void>;
  "acp-close": CustomEvent<void>;
  /** A ghost-text suggestion is shown (`ghost` option). */
  "acp-ghost-suggestion": CustomEvent<{ text: string; source: string }>;
  /** The user accepted a suggestion (Tab: all of it; Ctrl/Cmd+→: its next word, `partial`). */
  "acp-ghost-accepted": CustomEvent<{ text: string; source: string; partial: boolean }>;
}

/** The mounted chat. */
export interface AcpChat {
  readonly element: HTMLElement;
  readonly shadowRoot: ShadowRoot;
  /** The session store of the current connection (`null` before the first connect). */
  readonly store: AcpSessionStore | null;
  /** The connection settings (a copy). */
  readonly settings: AcpChatSettings;
  /**
   * Whether the connected agent receives the page tools and MCP servers: `null` before connecting
   * or without any; `false` for an agent without MCP over ACP (a notice says so too).
   */
  readonly toolsAvailable: boolean | null;
  readonly isOpen: boolean;
  /**
   * Sends a message (connects first when needed). One that could not be sent shows as the chat's error
   * (`acp-error`); only what the user wrote goes back into the input.
   */
  send(text: string): Promise<void>;
  /** Stops the running turn. */
  cancel(): Promise<void>;
  /** Clears the conversation and starts a fresh session. */
  newSession(): void;
  /**
   * Shows an earlier conversation and goes on with it (ACP `session/resume`): `sessionId` is the
   * `sessionId` of the `acp-connect` event's snapshot at that time. The agent replays the whole
   * conversation unless `options.replayFrom` says otherwise; replayed messages, tool calls and turns
   * fire no events. Rejects when the agent can't resume it (then the chat is empty and the next
   * message starts a new session).
   */
  resume(sessionId: string, options?: AcpResumeOptions): Promise<void>;
  /** Connects ahead of the first message (so the model options show). */
  connect(): Promise<void>;
  open(): void;
  close(): void;
  toggle(): void;
  /** Used from the next session on. */
  setSystemPrompt(prompt: string | (() => string)): void;
  /** Adds a page tool (from the next session on, or at once before the first message); returns its removal. */
  addTool(tool: PageTool): () => void;
  /** Adds a prompt template to the `/` menu and the page's MCP server; returns its removal. */
  addPrompt(prompt: PagePrompt): () => void;
  /** Adds a resource to the `@` picker and the page's MCP server; returns its removal. */
  addResource(resource: PageResource): () => void;
  updateSettings(patch: Partial<AcpChatSettings>): void;
  showSettings(show?: boolean): void;
  setFetch(fetch: FetchLike | undefined): void;
  /**
   * Shows the log of the ACP messages in an element of the page (which needs a height), beside the
   * chat; returns its removal. Throws without the `debug` option.
   */
  mountLog(element: HTMLElement): () => void;
  focus(): void;
  destroy(): void;
}

class ConnectionReset extends Error {
  constructor() {
    super("Connection was reset");
  }
}

/** Changes the text only when it is another one: screen readers read a live region that changes. */
function setText(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function dataUrlImage(url: string): { data: string; mimeType: string } | null {
  const m = /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(url);
  return m ? { mimeType: m[1]!, data: m[2]! } : null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const RASTER_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const TEXT_FILE_MIMES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
  "application/typescript",
  "application/x-sh",
  "application/sql",
  "image/svg+xml",
]);
const TEXT_FILE_EXTS = new Set([
  "txt",
  "md",
  "markdown",
  "json",
  "jsonc",
  "jsonl",
  "csv",
  "tsv",
  "xml",
  "svg",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "log",
  "html",
  "htm",
  "css",
  "scss",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "mts",
  "cts",
  "tsx",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "rb",
  "php",
  "swift",
  "sh",
  "bash",
  "zsh",
  "sql",
  "graphql",
  "diff",
  "patch",
  "dockerfile",
]);
const TEXT_FILE_NAMES = new Set(["makefile", "dockerfile", "license", "readme"]);
const FILE_ACCEPT =
  "image/png,image/jpeg,image/webp,image/gif,application/pdf,text/*,.md,.json,.yaml,.yml,.toml,.csv,.xml,.svg,.ts,.tsx,.js,.jsx,.py,.rs,.go,.sql,.sh";
const MAX_COMPOSER_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_COMPOSER_PDF_BYTES = 20 * 1024 * 1024;
const MAX_COMPOSER_TEXT_BYTES = 2 * 1024 * 1024;

interface ComposerImage {
  id: number;
  name: string;
  dataUrl: string;
}

interface ComposerFile {
  id: number;
  name: string;
  uri: string;
  mimeType: string;
  contents: EmbeddedResourceContents;
}

function fileExt(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

function classifyFile(file: File): { kind: "image" | "pdf" | "text"; mimeType: string } | null {
  const rawMime = (file.type || "").split(";")[0]!.trim().toLowerCase();
  const mime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  if (RASTER_IMAGE_MIMES.has(mime)) return { kind: "image", mimeType: mime };
  if (mime === "application/pdf") return { kind: "pdf", mimeType: "application/pdf" };
  if (mime.startsWith("text/") || TEXT_FILE_MIMES.has(mime)) return { kind: "text", mimeType: mime };
  if (!mime || mime === "application/octet-stream") {
    const ext = fileExt(file.name);
    if (ext === "pdf") return { kind: "pdf", mimeType: "application/pdf" };
    if (ext === "png") return { kind: "image", mimeType: "image/png" };
    if (ext === "jpg" || ext === "jpeg") return { kind: "image", mimeType: "image/jpeg" };
    if (ext === "webp") return { kind: "image", mimeType: "image/webp" };
    if (ext === "gif") return { kind: "image", mimeType: "image/gif" };
    if (TEXT_FILE_EXTS.has(ext) || TEXT_FILE_NAMES.has(file.name.toLowerCase())) {
      const fallback = ext === "json" ? "application/json" : ext === "svg" ? "image/svg+xml" : "text/plain";
      return { kind: "text", mimeType: fallback };
    }
  }
  return null;
}

function filesFromTransfer(transfer: DataTransfer | null | undefined): File[] {
  if (!transfer) return [];
  const out: File[] = [];
  if (transfer.items && transfer.items.length > 0) {
    for (const item of Array.from(transfer.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) out.push(file);
    }
  }
  if (out.length === 0 && transfer.files && transfer.files.length > 0) {
    out.push(...Array.from(transfer.files));
  }
  return out;
}

function transferHasFiles(transfer: DataTransfer | null | undefined): boolean {
  if (!transfer) return false;
  if (transfer.types && Array.from(transfer.types).includes("Files")) return true;
  if (transfer.files && transfer.files.length > 0) return true;
  if (transfer.items && Array.from(transfer.items).some((i) => i.kind === "file")) return true;
  return false;
}

function contextContents(ctx: ChatContextResource): EmbeddedResourceContents {
  const mimeType = ctx.mimeType ?? ("text" in ctx ? "text/plain" : "application/octet-stream");
  if ("text" in ctx) return { uri: ctx.uri, mimeType, text: String(ctx.text) };
  const blob = ctx.blob;
  if (typeof blob === "string") return { uri: ctx.uri, mimeType, blob };
  return { uri: ctx.uri, mimeType, blob: bytesToBase64(blob) };
}

/** A resource on its way into a message. */
interface OutgoingResource {
  uri: string;
  name: string;
  source: "resource" | "context";
  contents: EmbeddedResourceContents;
}

type MenuItem =
  | { kind: "prompt"; prompt: PagePrompt }
  | { kind: "command"; command: AvailableCommand }
  | { kind: "resource"; resource: PageResource };

interface MenuState {
  kind: "slash" | "at";
  /** The replaced range of the input. */
  start: number;
  end: number;
  items: MenuItem[];
  active: number;
}

/** 0: the name starts with the query, 1: contains it somewhere, -1: no match. */
function matchScore(query: string, ...fields: (string | null | undefined)[]): number {
  const q = query.toLowerCase();
  if (!q) return 0;
  if (fields[0]?.toLowerCase().startsWith(q)) return 0;
  return fields.some((f) => f?.toLowerCase().includes(q)) ? 1 : -1;
}

/** How often a message moves on to a new store when the page resets the connection under it. */
const MAX_RESETS = 5;
/** Longer input and output of a tool call shows shortened at first. */
const TOOL_TEXT_CHARS = 4000;

const STATUS_ICON: Record<string, string> = { completed: "✓", failed: "✕", waiting: "!" };

const STOP_NOTES: Record<string, string> = {
  cancelled: "Cancelled.",
  max_tokens: "Stopped: the output limit was reached.",
  max_turn_requests: "Stopped: the step limit was reached.",
  refusal: "The model declined to answer.",
  error: "Stopped by an error.",
};

type ShownImage = AcpUiMessage["images"][number];

interface ToolView {
  el: HTMLElement;
  /** The subagents that the call is about. */
  about: HTMLElement;
  diffs: HTMLElement;
  /** The `diffs` array the diff view shows. */
  diffSrc?: CollectedToolCall["diffs"] | null;
  status: HTMLElement;
  name: HTMLElement;
  body: HTMLElement;
  /** The page of the call, if its tool has one (MCP Apps). */
  app: { call: AppCall; frame: McpAppFrame | null; dropped: boolean } | null;
  appEl: HTMLElement;
  custom: HTMLElement;
  gallery: HTMLElement;
  /** The images in `gallery`. */
  images: readonly ShownImage[];
  last: CollectedToolCall | null;
}

interface ActiveCall {
  client: AcpClient;
  sessionId: string;
  hangUp?: VoiceCall["hangUp"];
  connected: boolean;
  said: VoiceTranscript[];
}

/** Whether the agent takes voice calls over WebRTC (see `voice.ts`). */
function offersVoice(caps: AgentCapabilities | null | undefined): boolean {
  const meta = caps?._meta?.agentpool as { realtime?: { transports?: unknown } } | null | undefined;
  const transports = meta?.realtime?.transports;
  return Array.isArray(transports) && transports.includes("webrtc");
}

/** What a resource without a name is called: the last part of its URI. */
function uriName(uri: string): string {
  const last =
    uri
      .replace(/[?#].*$/, "")
      .split("/")
      .filter(Boolean)
      .at(-1) ?? uri;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** A compaction's line in the log; its summary opens on a click. */
interface CompactionView {
  el: HTMLElement;
  label: HTMLElement;
  /** Shown instead of `label` once there is a summary to open. */
  details: HTMLDetailsElement;
  summary: HTMLElement;
  md: MarkdownView;
  shown: AcpUiCompaction | null;
}

/** What a compaction's line says. */
function compactionLabel({ status, error }: AcpUiCompaction): string {
  if (status === "in_progress") return "Compacting the conversation…";
  if (status === "completed") return "Conversation compacted";
  if (status === "cancelled") return "Compacting was cancelled";
  if (status === "failed") return error ? `Compacting failed: ${error}` : "Compacting failed";
  return `Compaction: ${status}`;
}

/** A subagent's card in the log of its parent; its own log opens on a click. */
interface SubagentView {
  el: HTMLElement;
  status: HTMLElement;
  name: HTMLElement;
  doing: HTMLElement;
  model: HTMLElement;
  stop: HTMLButtonElement;
  about: HTMLElement;
  aboutMd: MarkdownView;
  log: LogView;
  shown: AcpUiSubagent | null;
}

/** The name of what an option is set to. */
function choiceName(option: SessionConfigOption): string {
  if (option.type !== "select") return String(option.currentValue);
  const choices = (option.options ?? []).flatMap((e) => ("options" in e ? e.options : [e]));
  return choices.find((c) => c.value === option.currentValue)?.name || option.currentValue;
}

/** What a subagent's card says about its work, and its icon (a class of `.status`). */
function subagentState({ state, messages }: AcpUiSubagent): { label: string; icon: string } {
  if (!state) return { label: "", icon: "" }; // nothing is known: only its past is there
  if (state.state === "running") {
    const calls = messages.at(-1)?.toolCalls ?? [];
    const call = calls.find((t) => t.status === "pending" || t.status === "in_progress");
    return { label: call ? `Running ${call.title}…` : "Working…", icon: "in_progress" };
  }
  if (state.state === "requires_action") return { label: "Needs an answer", icon: "waiting" };
  if (state.state === "unknown") return { label: "Not known whether it still works", icon: "" };
  if (state.state !== "idle") return { label: String((state as { state: unknown }).state), icon: "" };
  if (state.stopReason === "error")
    return { label: state.error?.message ? `Failed: ${state.error.message}` : "Failed", icon: "failed" };
  if (state.stopReason && STOP_NOTES[state.stopReason]) return { label: STOP_NOTES[state.stopReason]!, icon: "" };
  if (state.background?.length) return { label: "Waits for work in the background", icon: "waiting" };
  return { label: "Done", icon: "completed" };
}

/** The messages of one session in the page: the chat's own, or those in a subagent's card. */
interface LogView {
  el: HTMLElement;
  views: Map<string, MessageView>;
  compactions: Map<string, CompactionView>;
  subagents: Map<string, SubagentView>;
}

interface MessageView {
  /** The subagent whose message it is; `null` for the session itself. */
  owner: string | null;
  el: HTMLElement;
  message: AcpUiMessage | null;
  streaming: boolean;
  md?: MarkdownView;
  textEl?: HTMLElement;
  thought?: HTMLDetailsElement;
  thoughtPre?: HTMLElement;
  tools?: HTMLElement;
  toolViews?: Map<string, ToolView>;
  images?: HTMLElement;
  /** The images in `images`. */
  shownImages?: readonly ShownImage[];
  note?: HTMLElement;
  meta?: HTMLElement;
}

/**
 * Mounts a chat with an ACP agent into `host` (in a shadow root): connection settings (BYOK keys
 * in the browser, the local `acp-web bridge`, a remote ACP endpoint), streamed Markdown, tool calls,
 * permission prompts, the agent's options (model, mode, …) and usage. Every option is optional.
 *
 * Slots for your own light-DOM content: `header`, `empty`, `composer` (next to the attachments),
 * `footer`.
 */
export function mountAcpChat(host: HTMLElement, options: AcpChatOptions = {}): AcpChat {
  const title = options.title ?? "AI Agent";
  const modes: AcpChatMode[] = options.modes?.length ? options.modes : ["byok", "bridge", "http"];
  const providers = options.providers?.length ? options.providers : DEFAULT_PROVIDERS;
  const storage =
    options.storage !== undefined ? options.storage : typeof localStorage === "object" ? localStorage : null;
  const storageKey = options.storageKey ?? "acp-web:chat:v1";
  const settings = loadSettings(storage, storageKey, {
    ...defaultSettings(providers, modes),
    // BYOK suggestions are paid requests: the user turns them on.
    ...(options.ghost?.source === "byok" || options.ghost?.judge === "byok" ? { ghostText: false } : {}),
    ...options.defaultSettings,
  });
  if (!modes.includes(settings.mode)) settings.mode = modes[0]!;
  if (!findPreset(providers, settings.provider)) {
    Object.assign(settings, {
      provider: providers[0]!.id,
      baseUrl: providers[0]!.baseUrl,
      model: providers[0]!.defaultModel,
    });
  }
  replaceRetiredModel(settings, providers);
  const renderMarkdown = options.renderMarkdown ?? createMarkdownView;
  const highlighter = options.highlight
    ? createLazyHighlighter(options.highlight === true ? {} : options.highlight)
    : null;
  const highlightCode: HighlightCode | undefined =
    options.highlightCode ??
    (highlighter
      ? (code, language) => (highlighter.want(language) ? highlighter.html(code, language) : null)
      : undefined);
  const markdownOptions = { highlightCode, allowRemoteImages: options.allowRemoteImages };
  const diffOptions = {
    tokens: highlighter
      ? (code: string, language: string) => (highlighter.want(language) ? highlighter.tokens(code, language) : null)
      : undefined,
  };
  const pageTools = createPageToolServer(options.toolServerName ?? "page");
  for (const tool of options.tools ?? []) pageTools.tools.set(tool.name, tool);
  for (const prompt of options.prompts ?? []) pageTools.prompts.set(prompt.name, prompt);
  for (const resource of options.resources ?? []) pageTools.resources.set(resource.uri, resource);
  const pageServerUsed = () => pageTools.tools.size + pageTools.prompts.size + pageTools.resources.size > 0;

  let systemPrompt = options.systemPrompt;
  let fetchImpl = options.fetch;
  let store: AcpSessionStore | null = null;
  let unsubscribe: (() => void) | null = null;
  let opening: Promise<AcpSessionStore> | null = null;
  let generation = 0;
  /** Counts the conversations ended on purpose; other resets (a new tool, settings) keep a message on its way. */
  let conversation = 0;
  let snapshot: AcpSessionSnapshot | null = null;
  /** A message waiting for `prepare` / the first connect, shown until the store takes it. */
  let preparing: { text: string; images: string[]; resources: AcpUiResource[] } | null = null;
  /** What `pendingEl` shows. */
  let shownPreparing: object | null = null;
  let shownPending: AcpSessionSnapshot["pending"] | undefined;
  /** Whether the current store serves the page's MCP server. */
  let pageServed = false;
  /** Resources attached to the next message. */
  const attached: PageResource[] = [];
  /** Images pasted, dropped, or picked in the composer for the next message. */
  const composerImages: ComposerImage[] = [];
  /** PDFs and text/code files pasted, dropped, or picked in the composer for the next message. */
  const composerFiles: ComposerFile[] = [];
  let composerAttachmentSeq = 0;
  const allowFileAttachments = options.fileAttachments !== false;
  let menu: MenuState | null = null;
  /** The input value the user closed the menu at (Esc): it stays closed until the input changes. */
  let menuDismissed: string | null = null;
  let menuCommands: readonly AvailableCommand[] = [];
  let argsState: { prompt: PagePrompt; inputs: Map<string, HTMLInputElement>; extra: string } | null = null;
  let localError: string | null = null;
  let notices: string[] = [];
  /** Notices about resources sent as text or not sent; kept for the session. */
  let resourceNotices: string[] = [];
  let toolsAvailable: boolean | null = null;
  let settingsOpen = !settingsReady(settings, providers) && settings.mode === "byok";
  let isOpen = !options.closable || Boolean(options.open);
  let destroyed = false;
  let renderedOptions: SessionConfigOption[] | null = null;
  let optionStatus = "";
  let optionSeq = 0;
  let optionPending = false;
  let shownNotices: readonly AcpUiNotice[] | undefined;
  const pendingPermissions = new Set<{ el: HTMLElement; resolve: (r: RequestPermissionResponse) => void }>();
  const seenTools = new Map<string, string>();
  /** The tool calls by `toolKey`, the last one where an agent used an id again. */
  const toolCards = new Map<string, ToolView>();
  /** Calls to a tool with a page that the agent has not reported yet, by `toolKey`. */
  const unseenApps = new Map<string, AppCall>();
  const endedTurns = new Set<string>();
  const announced = new Set<string>();
  /** A resumed session's past is being replayed: it is shown, but it doesn't happen again. */
  let replaying = false;
  /** A `resume()` that has not settled, successful or not; `null` as well once the store was reset. */
  let resuming: Promise<void> | null = null;
  let lastError: string | null = null;
  /** The voice call in progress; `hangUp` is missing while its module loads. */
  let voice: ActiveCall | null = null;
  /** Ghost-text autocomplete (`ghost` option), once `acp-web/ui/ghost` has loaded. */
  let ghost: GhostChatText | null = null;
  /** The raw messages (`debug` option). */
  const log = options.debug ? new MessageLog() : null;
  /** Removes the log that shows in the place of the messages; `null` when the messages show. */
  let hideLog: (() => void) | null = null;
  /** Removals of the logs that show, by `mountLog` too. */
  const shownLogs = new Set<() => void>();
  let logWindow: { win: Window; close: () => void } | null = null;

  // ----- DOM -------------------------------------------------------------------------------
  const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  root.replaceChildren();
  host.dataset.theme = options.theme ?? "auto";
  if (options.closable) host.setAttribute("closable", "");
  host.toggleAttribute("open", isOpen);

  const style = h("style", { text: CHAT_CSS + (options.styles ?? "") });
  const titleEl = h("span", { class: "title-text", text: title });
  const settingsBtn = h("button", { type: "button", class: "ghost", title: "Connection settings", text: "Setup" });
  const logBtn = h("button", {
    type: "button",
    class: "ghost",
    title: "Show the raw ACP messages",
    "aria-pressed": "false",
    text: "Log",
    hidden: !log,
  });
  const newBtn = h("button", { type: "button", class: "ghost", title: "Start a new conversation", text: "New" });
  const closeBtn = h("button", { type: "button", class: "ghost", title: "Close", "aria-label": "Close", text: "✕" });
  closeBtn.hidden = !options.closable;
  const header = h(
    "header",
    { class: "header", part: "header" },
    h(
      "div",
      { class: "title" },
      titleEl,
      options.badge === null ? null : h("span", { class: "badge", text: options.badge ?? "acp-web" }),
    ),
    h("slot", { name: "header" }),
    h("div", { class: "header-actions" }, logBtn, settingsBtn, newBtn, closeBtn),
  );

  const connDot = h("span", { class: "dot" });
  const connLabel = h("span", { class: "conn-label" });
  const configureBtn = h("button", { type: "button", class: "link small", text: "Configure" });
  const connBar = h("div", { class: "conn", part: "connection" }, connDot, connLabel, configureBtn);
  const optionsBar = h("div", { class: "options", part: "options" });

  // Settings
  const field = (label: string | Node, control: HTMLElement) =>
    h("label", { class: "field" }, h("span", {}, label), control);
  const modeSelect = h(
    "select",
    {},
    ...modes.map((m) =>
      h("option", {
        value: m,
        text: {
          byok: "API key in the browser (BYOK)",
          bridge: "Local agent (acp-web bridge)",
          http: "Remote ACP server (HTTP)",
        }[m],
      }),
    ),
  );
  const providerSelect = h("select", {}, ...providers.map((p) => h("option", { value: p.id, text: p.label })));
  const baseUrlInput = h("input", { type: "url", placeholder: "https://…/v1", spellcheck: "false" });
  const apiKeyInput = h("input", { type: "password", autocomplete: "off", spellcheck: "false" });
  const modelInput = h("input", { type: "text", placeholder: "Model id", spellcheck: "false" });
  const bridgeUrlInput = h("input", { type: "text", placeholder: "ws://127.0.0.1:4174", spellcheck: "false" });
  const bridgeCmd = h("code");
  const bridgeStatus = h("div", { class: "muted" });
  const copyBtn = h("button", { type: "button", text: "Copy command" });
  const probeBtn = h("button", { type: "button", text: "Test bridge" });
  const httpUrlInput = h("input", { type: "url", placeholder: "https://example.com/api/acp", spellcheck: "false" });
  const httpKeyInput = h("input", { type: "password", autocomplete: "off", placeholder: "optional" });
  const modeField = field("Connection", modeSelect);
  modeField.hidden = modes.length < 2;
  const baseUrlField = field("Base URL", baseUrlInput);
  const modelField = field("Model id", modelInput);
  const byokGroup = h(
    "div",
    { class: "settings-group" },
    field("Provider", providerSelect),
    baseUrlField,
    field(h("span", {}, "API key ", h("span", { class: "small", text: "(kept in this browser only)" })), apiKeyInput),
    modelField,
  );
  const bridgeGroup = h(
    "div",
    { class: "settings-group" },
    field("Bridge URL", bridgeUrlInput),
    h(
      "div",
      { class: "hint" },
      "Run a local ACP agent and connect it to this page:",
      bridgeCmd,
      h("div", { class: "row" }, copyBtn, probeBtn),
      bridgeStatus,
    ),
  );
  const httpGroup = h(
    "div",
    { class: "settings-group" },
    field("ACP endpoint", httpUrlInput),
    field("X-API-Key", httpKeyInput),
  );
  const saveBtn = h("button", { type: "submit", class: "primary", text: "Save & connect" });
  /** "Suggest completions", filled in when `acp-web/ui/ghost` loads. */
  const ghostSlot = options.ghost ? h("div", { class: "ghost-setting" }) : null;
  const settingsForm = h(
    "form",
    { class: "settings", part: "settings" },
    modeField,
    byokGroup,
    bridgeGroup,
    httpGroup,
    ghostSlot,
    h("div", { class: "settings-footer" }, saveBtn),
  );
  for (const group of [byokGroup, bridgeGroup, httpGroup])
    group.style.cssText = "display:flex;flex-direction:column;gap:10px";

  // Messages
  const emptyTitle = h("div", { class: "empty-title", text: options.emptyState?.title ?? "Ask the agent" });
  const emptyDesc = h("p", {
    text:
      options.emptyState?.description ??
      "Connect with your own API key, a local agent through the acp-web bridge, or a remote ACP server.",
  });
  const chips = h(
    "div",
    { class: "chips" },
    ...(options.starterPrompts ?? []).map((s) =>
      h("button", {
        type: "button",
        class: "chip",
        text: s.label,
        title: s.prompt,
        onclick: () => void submit(s.prompt),
      }),
    ),
  );
  const emptyEl = h(
    "div",
    { class: "empty", part: "empty" },
    h("slot", { name: "empty" }, emptyTitle, emptyDesc),
    chips,
  );
  const listEl = h("div", { class: "msg-list", style: "display:contents" });
  const pendingEl = h("div", { style: "display:contents" });
  const activityLabel = h("span");
  const activityEl = h(
    "div",
    { class: "activity", role: "status" },
    h("span", { class: "dots" }, h("i"), h("i"), h("i")),
    activityLabel,
  );
  const permissionsEl = h("div", { class: "permissions", style: "display:contents" });
  const noticesEl = h("div", { style: "display:contents" });
  const agentNoticesEl = h("div", { style: "display:contents" });
  const errorEl = h("div", { class: "error", role: "alert" });
  const messagesEl = h(
    "div",
    { class: "messages", part: "messages", role: "log", "aria-live": "polite" },
    emptyEl,
    listEl,
    pendingEl,
    activityEl,
    permissionsEl,
    noticesEl,
    agentNoticesEl,
    errorEl,
  );
  const logEl = h("div", { class: "log", part: "log", hidden: true });

  // Composer
  const input = h("textarea", {
    rows: 2,
    placeholder: options.placeholder ?? "Message the agent… (Enter to send, Shift+Enter for a new line)",
    "aria-label": "Message",
    "aria-autocomplete": "list",
    "aria-controls": "acp-menu",
  });
  const menuEl = h("div", {
    class: "menu",
    part: "menu",
    role: "listbox",
    id: "acp-menu",
    "aria-label": "Suggestions",
  });
  menuEl.hidden = true;
  const argsEl = h("div", { class: "prompt-args", part: "prompt-args", role: "group" });
  argsEl.hidden = true;
  const argsRunBtn = h("button", { type: "button", class: "primary", text: "Run" });
  const argsCancelBtn = h("button", { type: "button", text: "Cancel" });
  const attachedEl = h("div", { class: "res-chips", part: "attached-resources", "aria-label": "Attached resources" });
  attachedEl.hidden = true;
  const imagesEl = h("div", { class: "img-chips", part: "attached-images", "aria-label": "Attached images" });
  imagesEl.hidden = true;
  const fileInput = h("input", {
    type: "file",
    multiple: true,
    accept: FILE_ACCEPT,
    hidden: true,
    tabIndex: -1,
    "aria-hidden": "true",
  });
  const attachFileBtn = h("button", {
    type: "button",
    class: "attach-btn",
    part: "attach-button",
    title: "Attach image, PDF, or text file (or paste / drop)",
    "aria-label": "Attach files",
    text: "Attach",
    hidden: !allowFileAttachments,
  });
  const attachBoxes = (options.attachments ?? []).map((a) => {
    const box = h("input", { type: "checkbox" });
    return {
      attachment: a,
      box,
      el: h("label", { class: "attach", title: a.title }, box, h("span", { text: a.label })),
    };
  });
  const usageEl = h("span", { class: "usage" });
  // The quota pool's usage page (the agent's link): followed only by the user's click, in a new
  // tab that gets neither the opener nor the referrer.
  const usagePageEl = h("a", { class: "usage-page", target: "_blank", rel: "noopener noreferrer", text: "↗" });
  usagePageEl.hidden = true;
  const voiceEl = h("div", { class: "voice", part: "voice", hidden: true });
  const voiceBtn = h("button", { type: "button", hidden: true });
  const stopBtn = h("button", { type: "button", text: "Stop" });
  const sendBtn = h("button", { type: "submit", class: "primary", text: "Send" });
  const composer = h(
    "form",
    { class: "composer", part: "composer" },
    menuEl,
    argsEl,
    imagesEl,
    attachedEl,
    voiceEl,
    input,
    fileInput,
    h(
      "div",
      { class: "composer-row" },
      h(
        "div",
        { class: "composer-extras" },
        attachFileBtn,
        ...attachBoxes.map((a) => a.el),
        h("slot", { name: "composer" }),
        usageEl,
        usagePageEl,
      ),
      h("div", { class: "composer-actions" }, voiceBtn, stopBtn, sendBtn),
    ),
  );
  const lightboxImg = h("img", { alt: "" });
  const lightboxBtn = h("button", { type: "button", title: "Close", "aria-label": "Close", text: "✕" });
  const lightbox = h("dialog", { class: "lightbox", "aria-label": "Image" }, lightboxImg, lightboxBtn);

  root.append(
    style,
    header,
    connBar,
    optionsBar,
    settingsForm,
    logEl,
    messagesEl,
    composer,
    h("slot", { name: "footer" }),
    lightbox,
  );

  // ----- helpers ---------------------------------------------------------------------------
  const emit = (name: keyof AcpChatEventMap, detail?: unknown) => {
    host.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  };

  const openLightbox = (src: string, alt: string) => {
    lightboxImg.src = src;
    lightboxImg.alt = alt;
    lightbox.showModal(); // takes the focus, closes with Esc and gives the focus back
  };

  const imageEl = (src: string, alt: string) =>
    h(
      "button",
      { type: "button", class: "image", title: "Enlarge", onclick: () => openLightbox(src, alt) },
      h("img", { src, alt }),
    );

  // Its messages (their text is drawn a frame after `render()`, images load later) and the list itself.
  const list = followEnd(messagesEl);
  const mainLog = logView(listEl);

  const preset = () => findPreset(providers, settings.provider);
  const ready = () => settingsReady(settings, providers);
  const resolveSystemPrompt = () => (typeof systemPrompt === "function" ? systemPrompt() : systemPrompt);

  // ----- settings UI -----------------------------------------------------------------------
  function syncSettingsForm(): void {
    const p = preset();
    modeSelect.value = settings.mode;
    providerSelect.value = settings.provider;
    baseUrlInput.value = settings.baseUrl;
    apiKeyInput.value = settings.apiKey;
    apiKeyInput.placeholder = keyRequired(p) ? (p?.keyPlaceholder ?? "API key") : "optional";
    modelInput.value = settings.model;
    bridgeUrlInput.value = settings.bridgeUrl;
    httpUrlInput.value = settings.httpUrl;
    httpKeyInput.value = settings.httpApiKey;
    byokGroup.hidden = settings.mode !== "byok";
    bridgeGroup.hidden = settings.mode !== "bridge";
    httpGroup.hidden = settings.mode !== "http";
    baseUrlField.hidden = !p?.custom;
    modelField.hidden = !p?.custom;
    const origin =
      typeof location === "object" && location.origin && location.origin !== "null"
        ? location.origin
        : "https://your.site";
    bridgeCmd.textContent = (options.bridgeCommand ?? defaultBridgeCommand)(origin);
    settingsForm.hidden = !settingsOpen;
    ghost?.syncSetting();
    renderConnection();
  }

  function readSettingsForm(): void {
    settings.mode = modeSelect.value as AcpChatMode;
    settings.provider = providerSelect.value;
    const p = preset();
    settings.baseUrl = p?.custom ? baseUrlInput.value.trim() : (p?.baseUrl ?? baseUrlInput.value.trim());
    settings.apiKey = apiKeyInput.value.trim();
    // Known providers keep the model picked in the Model option (or their default).
    if (p?.custom) settings.model = modelInput.value.trim();
    settings.bridgeUrl = bridgeUrlInput.value.trim() || defaultSettings().bridgeUrl;
    settings.httpUrl = httpUrlInput.value.trim();
    settings.httpApiKey = httpKeyInput.value.trim();
  }

  function renderConnection(): void {
    const connected = Boolean(store?.isConnected);
    const lost = !connected && Boolean(snapshot?.sessionId);
    let label: string;
    let ok = ready();
    if (settings.mode === "byok") {
      const p = preset();
      label = ok
        ? `${p?.label ?? "BYOK"} · ${settings.model || "no model"}`
        : `${p?.label ?? "BYOK"} · add an API key to start`;
    } else if (settings.mode === "bridge") {
      label = `Local agent · ${snapshot?.agentInfo?.title ?? snapshot?.agentInfo?.name ?? settings.bridgeUrl}`;
    } else {
      ok = Boolean(settings.httpUrl);
      label = ok ? `Remote · ${settings.httpUrl}` : "Remote · set the endpoint URL";
    }
    connDot.className = `dot ${connected ? "ok" : ok ? "" : "warn"}`;
    connDot.title = connected
      ? "Connected"
      : lost
        ? "Connection lost: the next message connects again"
        : ok
          ? "Not connected yet"
          : "Setup needed";
    connLabel.textContent = label;
  }

  async function probeBridgeHealth(): Promise<void> {
    const url = bridgeUrlInput.value.trim() || defaultSettings().bridgeUrl;
    bridgeStatus.textContent = "Checking…";
    const health = await probeBridge(url, fetchImpl);
    bridgeStatus.textContent = health?.ok
      ? `✓ Bridge online (${health.agent ?? "agent"}${health.cwd ? ` in ${health.cwd}` : ""})`
      : "Not reachable: start the bridge command above.";
  }

  // ----- config options --------------------------------------------------------------------
  function renderOptions(force = false): void {
    const opts = snapshot?.configOptions ?? [];
    // A pick on its way: what comes meanwhile would set the control back while the user goes on.
    if (!force && (opts === renderedOptions || optionPending)) return;
    renderedOptions = opts;
    const focused = (root.activeElement as HTMLElement | null)?.dataset.option;
    optionsBar.replaceChildren();
    for (const opt of opts) {
      const wrap = h("label", { class: "option", title: opt.description ?? undefined });
      const name = h("span", { text: opt.name || opt.configId });
      if (opt.type === "boolean") {
        const box = h("input", { type: "checkbox", checked: Boolean(opt.currentValue) });
        box.dataset.option = opt.configId;
        box.addEventListener("change", () => void changeOption(opt.configId, box.checked));
        wrap.append(box, name);
      } else if (opt.type === "select") {
        const entries = opt.options ?? [];
        const count = entries.reduce(
          (n, e) => n + ("options" in e && Array.isArray(e.options) ? e.options.length : 1),
          0,
        );
        if (count <= 1) continue; // nothing to pick
        const sel = h("select");
        sel.dataset.option = opt.configId;
        const add = (parent: HTMLElement, c: { value: string; name?: string; description?: string | null }) =>
          parent.append(h("option", { value: c.value, text: c.name || c.value, title: c.description ?? undefined }));
        for (const entry of entries) {
          if ("options" in entry && Array.isArray(entry.options)) {
            const group = h("optgroup", { label: entry.name });
            for (const c of entry.options) add(group, c);
            sel.append(group);
          } else add(sel, entry as { value: string; name?: string });
        }
        if (!Array.from(sel.options).some((o) => o.value === opt.currentValue)) add(sel, { value: opt.currentValue });
        sel.value = opt.currentValue;
        sel.addEventListener("change", () => void changeOption(opt.configId, sel.value));
        wrap.append(name, sel);
      } else continue;
      optionsBar.append(wrap);
      if (opt.type === "select" && opt.category === "model") {
        // A closed select shows only the name, and not every browser has the choices' tooltips.
        const choices = (opt.options ?? []).flatMap((e) => ("options" in e ? e.options : [e]));
        const about = choices.find((c) => c.value === opt.currentValue)?.description?.trim();
        if (about) {
          const facts = h("span", { class: "model-facts", part: "model-facts", id: "model-facts", title: about });
          facts.append(visibleText(about.split("\n", 1)[0]!));
          wrap.querySelector("select")?.setAttribute("aria-describedby", facts.id);
          optionsBar.append(facts);
        }
      }
    }
    if (optionStatus) optionsBar.append(h("span", { class: "option-status", text: optionStatus }));
    optionsBar.hidden = !optionsBar.hasChildNodes();
    if (focused !== undefined) {
      const controls = Array.from(optionsBar.querySelectorAll<HTMLElement>("[data-option]"));
      controls.find((el) => el.dataset.option === focused)?.focus();
    }
    // BYOK: the picked model is also the one the next session starts with.
    const model = opts.find((o) => o.configId === "model" && o.type === "select");
    if (
      settings.mode === "byok" &&
      model &&
      typeof model.currentValue === "string" &&
      model.currentValue !== settings.model
    ) {
      settings.model = model.currentValue;
      saveChangedSettings(storage, storageKey, settings, ["model"]);
      renderConnection();
    }
  }

  async function changeOption(configId: string, value: string | boolean): Promise<void> {
    const s = store;
    if (!s) return;
    const seq = ++optionSeq;
    optionPending = true;
    optionStatus = "";
    optionsBar.setAttribute("aria-busy", "true"); // not disabled: that would take the focus away
    try {
      await s.setConfigOption(configId, value);
    } catch (err) {
      if (s === store && seq === optionSeq) optionStatus = `Could not change ${configId}: ${errorText(err)}`;
    }
    if (s !== store || seq !== optionSeq) return;
    optionPending = false;
    optionsBar.removeAttribute("aria-busy");
    renderOptions(true);
  }

  // ----- connection ------------------------------------------------------------------------
  async function resolveServers(): Promise<Record<string, McpHandlerLike>> {
    const extra = typeof options.mcpServers === "function" ? await options.mcpServers() : (options.mcpServers ?? {});
    return pageServerUsed() ? { [options.toolServerName ?? "page"]: pageTools, ...extra } : { ...extra };
  }

  /** The BYOK provider, key and model of the settings. */
  function byokConnection(s: AcpChatSettings): Required<
    Pick<GhostByokConnection, "api" | "baseUrl" | "apiKey" | "model">
  > & {
    headers?: Record<string, string>;
  } {
    const p = findPreset(providers, s.provider);
    return {
      api: p?.api ?? "openai",
      apiKey: s.apiKey.trim() || "no-key",
      model: s.model.trim() || p?.defaultModel || "",
      baseUrl: p?.custom ? s.baseUrl.trim() : p?.baseUrl || s.baseUrl.trim(),
      ...(p?.headers ? { headers: p.headers({ appName: options.appName ?? title, appUrl: options.appUrl }) } : {}),
    };
  }

  function makeTransport(
    s: AcpChatSettings,
    servers: Record<string, McpHandlerLike>,
  ): { transport: AcpTransport; inProcess: boolean } {
    const custom = options.createTransport?.({ ...s });
    if (custom) return { transport: custom, inProcess: false };
    if (s.mode === "bridge")
      return {
        transport: createWebSocketTransport(s.bridgeUrl.trim() || defaultSettings().bridgeUrl),
        inProcess: false,
      };
    if (s.mode === "http") {
      const key = s.httpApiKey.trim();
      return {
        transport: createHttpSseTransport(s.httpUrl.trim(), {
          ...(key ? { headers: { "x-api-key": key } } : {}),
          ...(fetchImpl ? { fetch: fetchImpl } : {}),
        }),
        inProcess: false,
      };
    }
    const p = preset();
    const conn = byokConnection(s);
    return {
      transport: createByokTransport({
        provider: conn.api,
        apiKey: conn.apiKey,
        model: conn.model,
        baseUrl: conn.baseUrl,
        ...(conn.headers ? { headers: conn.headers } : {}),
        mcpHandlers: Object.values(servers),
        availableModels: p?.models ?? [],
        ...(conn.model === p?.defaultModel ? { fallbackModels: p.models?.map((m) => m.id) } : {}),
        discoverModels: true,
        describeBenchmarks: true,
        ...options.byokOptions,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      }),
      inProcess: true,
    };
  }

  function ensureStore(): Promise<AcpSessionStore> {
    if (destroyed) return Promise.reject(new ConnectionReset());
    if (store) return Promise.resolve(store);
    if (opening) return opening;
    const gen = generation;
    const attempt = (async () => {
      if (!ready()) {
        settingsOpen = true;
        syncSettingsForm();
        throw new Error(
          settings.mode === "http" ? "Enter the ACP endpoint URL in Setup first." : "Enter an API key in Setup first.",
        );
      }
      const s = { ...settings };
      await options.prepare?.();
      if (destroyed || gen !== generation) throw new ConnectionReset();
      const servers = await resolveServers();
      if (destroyed || gen !== generation) throw new ConnectionReset();
      // The page's server counts as tools only with tools: prompts and resources work here anyway.
      const toolServers = Object.keys(servers).filter((n) => servers[n] !== pageTools || pageTools.tools.size > 0);
      const cwd =
        s.mode === "bridge"
          ? await bridgeSessionCwd(s.bridgeUrl.trim() || defaultSettings().bridgeUrl, fetchImpl)
          : "/";
      if (destroyed || gen !== generation) throw new ConnectionReset();
      const prompt = resolveSystemPrompt();
      const served = Object.fromEntries(
        Object.entries(servers).map(([name, server]) => [
          name,
          new AppServer(server, (call, sessionId, toolCallId) => onAppCall(next, call, sessionId, toolCallId)),
        ]),
      );
      let inProcess = false;
      const meta = options.sessionMeta?.(s.mode);
      const next = new AcpSessionStore({
        createTransport: () => {
          const made = makeTransport(s, served);
          inProcess = made.inProcess;
          return log ? log.tap(made.transport) : made.transport;
        },
        clientOptions: {
          clientInfo: options.clientInfo ?? { name: "acp-web-chat", title, version: VERSION },
          mcpServers: served,
          onPermissionRequest: options.onPermissionRequest ?? askPermission,
          ...(options.decisions ? { decisions: options.decisions } : {}),
        },
        sessionParams: { cwd, ...(prompt ? { systemPrompt: prompt } : {}), ...(meta ? { _meta: meta } : {}) },
      });
      store = next;
      pageServed = Object.values(servers).includes(pageTools);
      unsubscribe = next.subscribe(() => {
        if (store !== next) return;
        const before = snapshot;
        snapshot = next.getSnapshot();
        if (before?.sessionId && snapshot.sessionId && before.sessionId !== snapshot.sessionId) {
          unseenApps.clear();
          onConnected(toolServers, Boolean(prompt), inProcess);
          notices.unshift(`${agentName()} could not go on with the session: it doesn't know the messages before.`);
        }
        if (!before?.sessionId && snapshot.sessionId) onConnected(toolServers, Boolean(prompt), inProcess);
        // The past shows at once when it is complete: `resume()` renders it.
        if (replaying && snapshot.messages.length > 0 && !snapshot.error) return;
        render();
      });
      snapshot = next.getSnapshot();
      return next;
    })();
    opening = attempt;
    const clear = () => {
      if (opening === attempt) opening = null;
    };
    attempt.then(clear, clear);
    return attempt;
  }

  /** The agent is connected: say so when it can't receive what the page offers it. */
  function onConnected(serverNames: string[], hasPrompt: boolean, inProcess: boolean): void {
    const caps = snapshot?.agentCapabilities;
    const agent = snapshot?.agentInfo?.title ?? snapshot?.agentInfo?.name ?? "This agent";
    notices = [];
    if (serverNames.length === 0) toolsAvailable = null;
    else {
      toolsAvailable = inProcess || Boolean(caps?.session?.mcp?.acp);
      if (!toolsAvailable) {
        notices.push(`${agent} can't use this page's tools (no MCP over ACP support), so it works without them.`);
        emit("acp-tools-unavailable", { servers: serverNames, agent });
      }
    }
    if (hasPrompt && !caps?.session?.systemPrompt) {
      notices.push(`${agent} doesn't accept a system prompt, so it doesn't get this page's instructions.`);
    }
    emit("acp-connect", { snapshot });
  }

  /** The user or the page ends the conversation: a message on its way is withdrawn. */
  function endConversation(): void {
    conversation += 1;
    preparing = null;
    disposeStore();
  }

  // ----- voice -----------------------------------------------------------------------------
  function endCall(): void {
    const call = voice;
    voice = null;
    call?.hangUp?.();
  }

  async function startCall(): Promise<void> {
    const client = store?.client;
    const sessionId = snapshot?.sessionId;
    if (voice || !client || !sessionId) return;
    const call: ActiveCall = { client, sessionId, connected: false, said: [] };
    voice = call;
    localError = null;
    render();
    const ended = (error: string | null) => {
      if (voice !== call) return;
      voice = null;
      if (error) localError = error;
      render();
    };
    try {
      const { startVoiceCall } = await import("./voice.js");
      if (voice !== call) return;
      call.hangUp = startVoiceCall({
        client,
        sessionId,
        onConnected: () => {
          call.connected = true;
          if (voice === call) render();
        },
        onTranscript: (t) => {
          const last = call.said.at(-1);
          // The last two things said: the captions, not a record (the turns are in the chat).
          if (last?.role !== t.role || last.final) call.said = [...call.said, t].slice(-2);
          else call.said = [...call.said.slice(0, -1), { ...t, text: t.final ? t.text : last.text + t.text }];
          if (voice === call) render();
        },
        onEnd: ended,
      }).hangUp;
    } catch (err) {
      ended(errorText(err));
    }
  }

  function renderVoice(): void {
    // The connection was lost, or the session is another one.
    if (voice && (store?.client !== voice.client || snapshot?.sessionId !== voice.sessionId)) endCall();
    const can = options.voice !== false && typeof RTCPeerConnection === "function" && navigator.mediaDevices;
    voiceBtn.hidden = !voice && !(can && store?.client && offersVoice(snapshot?.agentCapabilities));
    setText(voiceBtn, voice ? "Hang up" : "Talk");
    voiceBtn.title = voice ? "End the voice call" : "Talk with the agent (uses the microphone)";
    voiceEl.hidden = !voice;
    if (!voice) return voiceEl.replaceChildren();
    const said = voice.said
      .filter((t) => t.text.trim())
      .map((t) => h("div", {}, h("b", { text: t.role === "user" ? "You: " : "Agent: " }), t.text.trim()));
    const status = h("div", { class: "muted", text: voice.connected ? "Listening…" : "Calling…" });
    voiceEl.replaceChildren(...(said.length ? said : [status]));
    voiceEl.scrollTop = voiceEl.scrollHeight;
  }

  // ----- log of the messages (`debug`) -------------------------------------------------------
  /** Shows the log in `element` as soon as its module is there; returns its removal. */
  function showLog(element: HTMLElement, messages: MessageLog): () => void {
    let unmount: (() => void) | null = null;
    const remove = () => {
      shownLogs.delete(remove);
      unmount?.();
    };
    shownLogs.add(remove);
    import("./log.js")
      .then((view) => {
        if (!shownLogs.has(remove)) return;
        const popOut = () => {
          if (logWindow && !logWindow.win.closed) logWindow.win.focus();
          else logWindow = view.openLogWindow(messages, host, `${title}: ACP messages`);
          if (!logWindow) return false;
          toggleLog(messages); // the chat shows its messages again
          logBtn.focus();
          return true;
        };
        unmount = view.mountLogView(element, messages, { chat: host, popOut: element === logEl ? popOut : undefined });
      })
      .catch((err) => {
        if (!shownLogs.has(remove)) return;
        shownLogs.delete(remove);
        localError = `The log could not be loaded: ${errorText(err)}`;
        if (element === logEl)
          toggleLog(messages); // the messages again, not an empty log
        else render();
      });
    return remove;
  }

  /** The log in the place of the messages, or the messages again. */
  function toggleLog(messages: MessageLog): void {
    if (hideLog) {
      hideLog();
      hideLog = null;
    } else hideLog = showLog(logEl, messages);
    logBtn.setAttribute("aria-pressed", String(Boolean(hideLog)));
    logEl.hidden = !hideLog;
    messagesEl.classList.toggle("below-log", Boolean(hideLog));
    render();
    list.toEnd();
  }

  /** Resets the connection; a message that is `preparing` stays and goes to the next store. */
  function disposeStore(): void {
    generation += 1;
    endCall();
    opening = null;
    resuming = null;
    unsubscribe?.();
    unsubscribe = null;
    store?.dispose();
    store = null;
    snapshot = null;
    ghost?.reset();
    localError = null;
    notices = [];
    resourceNotices = [];
    toolsAvailable = null;
    pageServed = false;
    optionStatus = "";
    optionSeq += 1;
    optionPending = false;
    optionsBar.removeAttribute("aria-busy");
    for (const p of pendingPermissions) p.resolve({ outcome: { outcome: "cancelled" } });
    pendingPermissions.clear();
    permissionsEl.replaceChildren();
    clearLog(mainLog);
    seenTools.clear();
    unseenApps.clear();
    endedTurns.clear();
    announced.clear();
    replaying = false;
    lastError = null;
    renderOptions(true);
    render();
  }

  /** Whether the session has no message yet, so a new store can take its place. */
  function isFresh(): boolean {
    return Boolean(store) && !preparing && !snapshot?.messages.length && !snapshot?.pending.length;
  }

  /** Connects in the background; failures show as the chat's error. */
  function warmUp(): void {
    if (destroyed || store || opening || !ready()) return;
    ensureStore()
      .then((s) => s.connect())
      .catch((err) => {
        if (err instanceof ConnectionReset) return;
        if (!store) localError = errorText(err);
        render();
      });
  }

  // ----- permissions -----------------------------------------------------------------------
  function askPermission(
    params: RequestPermissionRequest,
    { signal }: AgentRequestContext,
    /** Who asks, if not the agent. */
    asker = "",
  ): Promise<RequestPermissionResponse> {
    return new Promise((resolve) => {
      const subject = params.subject;
      const what = params.title || (subject?.type === "tool_call" ? subject.toolCall?.title : "") || "an action";
      const title = h("div", { class: "permission-title" });
      const asking = subagentOf(params.sessionId);
      if (asker) title.append(visibleText(asker), " wants to: ");
      else if (!asking) title.append("The agent wants to: ");
      else if (!asking.title) title.append("A subagent wants to: ");
      else title.append("The subagent “", visibleText(asking.title), "” wants to: ");
      title.append(visibleText(what));
      const body = h("div", { class: "permission-body", tabindex: "0" }, title);
      if (params.description) {
        const description = h("div", { class: "permission-text muted" });
        description.append(visibleText(params.description));
        body.append(description);
      }
      if (subject?.type === "tool_call") {
        const details = subject.toolCall ? toolCallDetails(subject.toolCall, what) : [];
        if (details.length === 0) details.push(h("div", { class: "muted", text: "The agent sent no details." }));
        body.append(...details);
      } else if (subject) {
        // A kind of request this chat does not know shows as the agent sent it.
        const pre = h("pre");
        pre.append(
          visibleText(
            subject.type === "command"
              ? `$ ${subject.command}\n(in ${subject.cwd})`
              : JSON.stringify(subject as unknown, null, 2),
          ),
        );
        body.append(pre);
      }
      const more = h("div", {
        class: "small muted",
        text: "There is more below: scroll to see all of it.",
        hidden: true,
      });
      const updateMore = () => {
        more.hidden = body.scrollHeight - body.clientHeight - body.scrollTop < 8;
      };
      body.addEventListener("scroll", updateMore);
      body.addEventListener("toggle", updateMore, true); // a file of a diff was folded

      const resized = typeof ResizeObserver === "function" ? new ResizeObserver(updateMore) : null;
      const aborted = () => finish({ outcome: { outcome: "cancelled" } });
      const entry = { el: h("div"), resolve: (r: RequestPermissionResponse) => resolve(r) };
      const finish = (r: RequestPermissionResponse, click?: MouseEvent) => {
        if (!pendingPermissions.delete(entry)) return;
        signal.removeEventListener("abort", aborted);
        resized?.disconnect();
        // Not after a click or tap (`detail`): focusing the input would open a phone's keyboard.
        const focused = !click?.detail && entry.el.contains(root.activeElement);
        entry.el.remove();
        // On the next card, not its first button: a key that is held down must not answer it too.
        if (focused) ((permissionsEl.firstElementChild as HTMLElement | null) ?? input).focus();
        resolve(r);
        render();
      };
      const buttons = params.options.map((o) => {
        const button = h("button", {
          type: "button",
          class: o.kind.startsWith("allow") ? "allow" : o.kind.startsWith("reject") ? "reject" : "",
          onclick: (e: MouseEvent) => finish({ outcome: { outcome: "selected", optionId: o.optionId } }, e),
        });
        button.append(visibleText(o.name));
        return button;
      });
      if (buttons.length === 0) {
        buttons.push(
          h("button", {
            type: "button",
            text: "Dismiss",
            onclick: (e: MouseEvent) => finish({ outcome: { outcome: "cancelled" } }, e),
          }),
        );
      }
      entry.el = h(
        "div",
        {
          class: "permission",
          part: "permission",
          role: "alertdialog",
          "aria-label": "Permission request",
          tabindex: "-1",
        },
        body,
        more,
        h("div", { class: "row" }, ...buttons),
      );
      pendingPermissions.add(entry);
      signal.addEventListener("abort", aborted);
      permissionsEl.append(entry.el);
      // Also runs when the chat is opened or its width changes.
      resized?.observe(body);
      render();
      list.toEnd();
    });
  }

  /** What a tool call that needs permission does: everything the agent said about it. */
  function toolCallDetails(call: ToolCallUpdate, shownTitle: string): HTMLElement[] {
    const out: HTMLElement[] = [];
    const block = (label: string, text: string) => {
      const pre = h("pre");
      pre.append(visibleText(text));
      out.push(h("div", { class: "small muted", text: label }), pre);
    };
    const name = call.title || call.name;
    if (name && name !== shownTitle) {
      const line = h("div", { class: "permission-text" });
      line.append(visibleText(name));
      out.push(line);
    }
    const listed = new Set<string>();
    for (const item of call.content ?? []) {
      if (item.type === "diff") {
        for (const change of item.changes ?? []) if (change.path) listed.add(change.path);
        const box = h("div", { part: "diff" });
        renderDiffView(item, box, { complete: true });
        out.push(box);
      } else if (item.type === "content" && item.content?.type === "text") {
        block("Details", item.content.text);
      } else if (item.type === "content" && item.content?.type === "image") {
        out.push(imageEl(`data:${item.content.mimeType};base64,${item.content.data}`, "Image"));
      } else {
        block("Details", JSON.stringify(item, null, 2));
      }
    }
    const paths = (call.locations ?? []).map((l) => l.path).filter((path) => path && !listed.has(path));
    if (paths.length > 0) block("Files", paths.join("\n"));
    if (call.rawInput !== undefined && call.rawInput !== null) block("Input", JSON.stringify(call.rawInput, null, 2));
    return out;
  }

  // ----- messages --------------------------------------------------------------------------
  function userView(
    m: { text: string; images: { data: string; mimeType: string }[]; resources?: AcpUiResource[] },
    pending: string | null,
  ): HTMLElement {
    return h(
      "div",
      { class: `msg msg-user${pending !== null ? " msg-pending" : ""}`, part: "message user-message" },
      pending ? h("div", { class: "msg-tag", text: pending }) : null,
      m.text ? h("div", { class: "text", text: m.text }) : null,
      m.resources?.length
        ? h(
            "div",
            { class: "res-list" },
            ...m.resources.map((r) =>
              h("span", {
                class: "res-chip",
                part: "resource-chip",
                title: r.uri,
                text: r.name ?? pageTools.resources.get(r.uri)?.name ?? uriName(r.uri),
              }),
            ),
          )
        : null,
      m.images.length
        ? h(
            "div",
            { class: "thumbs" },
            ...m.images.map((img) => imageEl(`data:${img.mimeType};base64,${img.data}`, "Attached image")),
          )
        : null,
    );
  }

  const subagentOf = (sessionId: string | null | undefined): AcpUiSubagent | undefined =>
    snapshot?.subagents.find((s) => s.sessionId === sessionId);

  /** What a session is called in the text. */
  function sessionName(sessionId: string | null | undefined): string {
    if (!sessionId) return "another session";
    const subagent = subagentOf(sessionId);
    if (subagent) return subagent.title || "a subagent";
    return sessionId === snapshot?.sessionId ? "the main agent" : "another session";
  }

  /** A message between two sessions: whom it is from or to, and its text on a click. */
  function sessionMessageView(owner: string | null): MessageView {
    const textEl = h("div", { class: "md", part: "markdown" });
    const images = h("div", { class: "gallery" });
    const meta = h("summary");
    // Open in a subagent's card: what it was asked to do, and its answer.
    const open = owner !== null;
    const el = h("details", { class: "msg-session", part: "session-message", open }, meta, textEl, images);
    const md = renderMarkdown(textEl, markdownOptions);
    return { owner, el, message: null, streaming: false, md, textEl, images, shownImages: [], meta };
  }

  function updateSessionMessage(view: MessageView, m: AcpUiMessage, first: boolean): void {
    const own = view.owner ?? snapshot?.sessionId;
    const { senderSessionId: from, recipientSessionId: to } = m;
    const sent = Boolean(from) && from === own;
    setText(
      view.meta!,
      sent ? `To ${sessionName(to)}` : from || to === own ? `From ${sessionName(from)}` : "Message between sessions",
    );
    // The card of the subagent begins with the same text.
    view.el.hidden = sent && first && Boolean(subagentOf(to)?.messages.some((other) => other.role === "session"));
    if (view.message === m) return;
    view.message = m;
    view.md!.update(m.text, false);
    showImages(view.images!, view.shownImages!, m.images, "Image");
    view.shownImages = m.images;
  }

  function assistantView(owner: string | null): MessageView {
    const thoughtPre = h("pre");
    const thought = h("details", { class: "thought" }, h("summary", { text: "Reasoning" }), thoughtPre);
    const tools = h("div", { class: "tools" });
    const textEl = h("div", { class: "md", part: "markdown" });
    const images = h("div", { class: "gallery" });
    const note = h("div", { class: "note" });
    const meta = h("div", { class: "meta" });
    const el = h(
      "div",
      { class: "msg msg-assistant", part: "message assistant-message" },
      thought,
      tools,
      textEl,
      images,
      note,
      meta,
    );
    return {
      owner,
      el,
      message: null,
      streaming: false,
      md: renderMarkdown(textEl, markdownOptions),
      textEl,
      thought,
      thoughtPre,
      tools,
      toolViews: new Map(),
      images,
      shownImages: [],
      note,
      meta,
    };
  }

  /** Makes `el`, which shows the images `shown`, show `images`; the ones both start with stay. */
  function showImages(el: HTMLElement, shown: readonly ShownImage[], images: readonly ShownImage[], alt: string): void {
    let same = 0;
    while (
      same < images.length &&
      shown[same]?.data === images[same]!.data &&
      shown[same]?.mimeType === images[same]!.mimeType
    )
      same++;
    while (el.children.length > same) el.lastElementChild!.remove();
    for (const img of images.slice(same)) el.append(imageEl(`data:${img.mimeType};base64,${img.data}`, alt));
  }

  function renderDiffs(tv: ToolView, tc: CollectedToolCall): void {
    if (tv.diffSrc === tc.diffs) return;
    tv.diffSrc = tc.diffs;
    const diffs = tc.diffs ?? [];
    tv.diffs.replaceChildren();
    for (const diff of diffs) {
      const box = h("div", { part: "diff" });
      try {
        if (options.renderDiff) options.renderDiff(diff, box);
        else renderDiffView(diff, box, diffOptions);
      } catch (err) {
        box.textContent = `Diff view failed: ${errorText(err)}`;
      }
      tv.diffs.append(box);
    }
  }

  /** A tool's input or output; of a long one the start and the end until someone asks for all of it. */
  function toolText(body: HTMLElement, text: string): HTMLElement[] {
    if (text.length <= TOOL_TEXT_CHARS || body.classList.contains("all")) return [h("pre", { text })];
    const half = TOOL_TEXT_CHARS / 2;
    const middle = h("div", { class: "row small muted" });
    const rest = h("pre", { text: text.slice(-half) });
    const showAll = () => {
      body.classList.add("all"); // stays when the tool call is updated
      middle.previousElementSibling?.remove();
      middle.remove();
      rest.textContent = text;
    };
    middle.append(
      `… ${(text.length - TOOL_TEXT_CHARS).toLocaleString("en")} characters not shown …`,
      h("button", { type: "button", text: "Show all", onclick: showAll }),
    );
    return [h("pre", { text: text.slice(0, half) }), middle, rest];
  }

  /** The key of a tool call in the page: its id is unique in its session only. */
  const toolKey = (owner: string | null, toolCallId: string) => JSON.stringify([owner, toolCallId]);
  const isOver = ({ status }: CollectedToolCall) =>
    status === "completed" || status === "failed" || status === "cancelled";

  /**
   * The agent calls a tool with a page. Returns the call that gets the result. Several requests may
   * belong to one tool call: the first one has its page, and later ones only bring what is missing.
   */
  function onAppCall(from: AcpSessionStore, call: AppCall, sessionId: string, toolCallId: string): AppCall {
    const { sessionId: main, subagents } = from.getSnapshot();
    // MCP over ACP: whoever shows a call by its session has to know that session, or refuse the call.
    if (sessionId !== main && !subagents.some((s) => s.sessionId === sessionId))
      throw new AcpError(-32602, `Unknown session "${sessionId}"`);
    if (from !== store) return call;
    const key = toolKey(sessionId === main ? null : sessionId, toolCallId);
    const same = (known: AppCall | undefined) => known && !known.outcome && known.uri === call.uri;
    const card = toolCards.get(key);
    const known = card?.app?.call ?? unseenApps.get(key);
    if (same(known)) return known!;
    // A finished card is an earlier call with the same id: the agent has yet to report this one.
    if (!card?.last || isOver(card.last)) unseenApps.set(key, call);
    else if (!card.app) showApp(card, call);
    return call;
  }

  function showApp(tv: ToolView, call: AppCall): void {
    dropApp(tv);
    const app: NonNullable<ToolView["app"]> = { call, frame: null, dropped: false };
    tv.app = app;
    import("./mcp-app-frame.js")
      .then(({ showMcpApp }) => {
        if (app.dropped) return;
        app.frame = showMcpApp({
          element: tv.appEl,
          call,
          chat: host,
          confirm: (tool, input, signal) => confirmAppCall(call, tool, input, signal),
          propose: putBack,
        });
      })
      .catch((err) => console.warn("acp-web: the pages of tools could not load", err));
  }

  function dropApp(tv: ToolView): void {
    if (!tv.app) return;
    tv.app.dropped = true;
    tv.app.frame?.dispose();
    tv.app = null;
  }

  /** The page of `call` wants to call a tool of its server that may change something. */
  async function confirmAppCall(call: AppCall, tool: AppTool, input: unknown, signal: AbortSignal): Promise<boolean> {
    const { outcome } = await askPermission(
      {
        sessionId: snapshot?.sessionId ?? "",
        title: `run ${tool.name}`,
        subject: { type: "tool_call", toolCall: { toolCallId: "", title: `run ${tool.name}`, rawInput: input } },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
      { signal },
      `The page of ${call.tool.name}`,
    );
    return outcome.outcome === "selected" && outcome.optionId === "allow";
  }

  function updateTool(view: MessageView, tc: CollectedToolCall): void {
    const key = toolKey(view.owner, tc.toolCallId);
    let tv = view.toolViews!.get(tc.toolCallId);
    const isNew = !tv;
    if (!tv) {
      const status = h("span", { class: "status" });
      const name = h("span", { class: "tool-name" });
      const body = h("div", { class: "tool-body" });
      const about = h("span", { class: "tool-about" });
      const details = h("details", { class: "tool-details" }, h("summary", {}, status, name, about), body);
      const custom = h("div", { class: "tool-custom" });
      const diffs = h("div", { class: "tool-diffs" });
      const gallery = h("div", { class: "gallery" });
      const appEl = h("div");
      const el = h("div", { class: "tool", part: "tool-call" }, details, appEl, diffs, custom, gallery);
      const shown = { diffSrc: undefined, images: [], last: null, app: null };
      tv = { el, about, diffs, status, name, body, appEl, custom, gallery, ...shown };
      view.toolViews!.set(tc.toolCallId, tv);
      view.tools!.append(el);
      toolCards.set(key, tv);
    }
    const unseen = unseenApps.get(key);
    if (unseen && toolCards.get(key) === tv && (isNew || !isOver(tc))) {
      unseenApps.delete(key);
      showApp(tv, unseen);
    }
    if (tv.last === tc) return;
    tv.last = tc;
    tv.el.dataset.tool = tc.name ?? tc.title;
    tv.status.className = `status ${tc.status}`;
    tv.status.textContent = STATUS_ICON[tc.status] ?? "";
    tv.status.title = tc.status;
    tv.name.textContent = tc.title || tc.name || tc.toolCallId;
    // Without a result from the server: the turn was stopped, or the connection is gone.
    if (tv.app && (tc.status === "cancelled" || tc.status === "failed"))
      settleApp(tv.app.call, { cancelled: tc.status });
    tv.about.textContent = (tc.sessions ?? []).map((id) => `→ ${sessionName(id)}`).join(" ");
    const parts: HTMLElement[] = [];
    if (tc.rawInput !== undefined && tc.rawInput !== null) {
      parts.push(
        h("div", { class: "small muted", text: "Input" }),
        ...toolText(tv.body, JSON.stringify(tc.rawInput, null, 2)),
      );
    }
    let output = tc.content
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    // Some results come only as `rawOutput`, e.g. an MCP tool's structured content.
    if (!output && !tc.diffs?.length && !tc.content.some((b) => b.type === "image") && tc.rawOutput != null)
      output = typeof tc.rawOutput === "string" ? tc.rawOutput : JSON.stringify(tc.rawOutput, null, 2);
    if (output) parts.push(h("div", { class: "small muted", text: "Output" }), ...toolText(tv.body, output));
    tv.body.replaceChildren(...parts);
    const imgs = tc.content.filter((b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image");
    showImages(tv.gallery, tv.images, imgs, `${tc.title || "Tool"} image`);
    tv.images = imgs;
    renderDiffs(tv, tc);
    const renderer =
      options.toolRenderers?.[tc.name ?? ""] ?? options.toolRenderers?.[tc.title] ?? options.toolRenderers?.["*"];
    if (renderer) {
      try {
        renderer({ toolCall: tc, element: tv.custom, chat });
      } catch (err) {
        tv.custom.textContent = `Tool renderer failed: ${errorText(err)}`;
      }
    }
    const detail = { toolCall: tc, ...(view.owner !== null ? { subagent: view.owner } : {}) };
    const before = seenTools.get(key);
    if (before === undefined && !replaying) emit("acp-tool-call", detail);
    if (!replaying && before !== tc.status && (tc.status === "completed" || tc.status === "failed"))
      emit("acp-tool-result", detail);
    seenTools.set(key, tc.status);
  }

  function updateAssistant(view: MessageView, m: AcpUiMessage, streaming: boolean): void {
    if (view.message === m && view.streaming === streaming) return;
    const prev = view.message;
    view.message = m;
    if (m.thoughts && m.thoughts !== prev?.thoughts) view.thoughtPre!.textContent = m.thoughts;
    view.thought!.hidden = !m.thoughts;
    for (const tc of m.toolCalls) updateTool(view, tc);
    if (m.text !== prev?.text || streaming !== view.streaming) view.md!.update(m.text, streaming);
    view.streaming = streaming;
    // Images in the message itself (tool images show in their tool call).
    const toolImages = m.toolCalls.reduce((n, tc) => n + tc.content.filter((b) => b.type === "image").length, 0);
    const own = m.images.slice(0, Math.max(0, m.images.length - toolImages));
    showImages(view.images!, view.shownImages!, own, "Image");
    view.shownImages = own;
    const ended = m.stopReason !== undefined && !streaming;
    view.note!.textContent = ended
      ? (STOP_NOTES[m.stopReason!] ?? (!m.text && m.toolCalls.length === 0 ? "Done." : ""))
      : "";
    view.note!.hidden = !view.note!.textContent;
    view.meta!.textContent = m.usage ? formatTurnUsage(m.usage) : "";
    view.meta!.hidden = !m.usage;
    if (ended && view.owner === null && !endedTurns.has(m.id)) {
      endedTurns.add(m.id);
      // What the agent did not report in its turn must not come up in a later call with the same id.
      for (const key of unseenApps.keys()) if (JSON.parse(key)[0] === null) unseenApps.delete(key);
      if (replaying) return;
      emit("acp-message", { message: m });
      emit("acp-turn-end", { message: m, stopReason: m.stopReason });
    }
  }

  function compactionView(): CompactionView {
    const label = h("div", { class: "compaction-label" });
    const summary = h("summary");
    const body = h("div", { class: "md", part: "markdown" });
    const details = h("details", { hidden: true }, summary, body);
    const el = h("div", { class: "compaction", part: "compaction", role: "status" }, label, details);
    return { el, label, details, summary, md: renderMarkdown(body, markdownOptions), shown: null };
  }

  function updateCompaction(view: CompactionView, compaction: AcpUiCompaction): void {
    if (view.shown === compaction) return;
    const text = compactionLabel(compaction);
    const open = Boolean(compaction.summary);
    view.el.dataset.status = compaction.status;
    setText(view.label, text);
    setText(view.summary, text);
    view.label.hidden = open;
    view.details.hidden = !open;
    if (compaction.summary !== view.shown?.summary || compaction.status !== view.shown?.status)
      view.md.update(compaction.summary, compaction.status === "in_progress");
    view.shown = compaction;
  }

  /** One of the agent's notices, with a button that closes it. */
  function noticeView(notice: AcpUiNotice): HTMLElement {
    const text = notice.subagent ? `${sessionName(notice.subagent)}: ${notice.title}` : notice.title;
    const title = notice.count > 1 ? `${text} (${notice.count}×)` : text;
    return h(
      "div",
      {
        class: "notice agent-notice",
        part: "notice agent-notice",
        role: notice.severity === "error" ? "alert" : "status",
        "data-severity": notice.severity,
      },
      h(
        "div",
        { class: "notice-text" },
        h("strong", { text: title }),
        notice.description && h("div", { text: notice.description }),
      ),
      h("button", {
        class: "ghost notice-close",
        type: "button",
        title: "Close",
        "aria-label": "Close",
        text: "×",
        onclick: () => store?.dismissNotice(notice.id),
      }),
    );
  }

  function subagentView(sessionId: string): SubagentView {
    const status = h("span", { class: "status" });
    const name = h("span", { class: "subagent-name" });
    const doing = h("span", { class: "subagent-doing" });
    const model = h("div", { class: "small muted" });
    const about = h("div", { class: "md subagent-about", part: "markdown" });
    const messages = h("div", { class: "subagent-log" });
    const stop = h("button", {
      type: "button",
      class: "subagent-stop",
      text: "Stop",
      onclick: () => store?.cancelSubagent(sessionId).catch(() => {}), // the lost connection shows by itself
    });
    const details = h(
      "details",
      { class: "tool-details" },
      h("summary", {}, status, name, doing),
      h("div", { class: "subagent-body" }, about, model, messages),
    );
    const el = h("div", { class: "tool subagent", part: "subagent" }, details, stop);
    const aboutMd = renderMarkdown(about, markdownOptions);
    return { el, status, name, doing, model, stop, about, aboutMd, log: logView(messages), shown: null };
  }

  function updateSubagent(view: SubagentView, subagent: AcpUiSubagent): void {
    const { title, description, state, cancellable, configOptions } = subagent;
    const { shown } = view;
    const works = state?.state === "running" || state?.state === "requires_action";
    if (shown !== subagent) {
      view.shown = subagent;
      const { label, icon } = subagentState(subagent);
      view.el.dataset.state = state?.state ?? "";
      // Without a known state, its unfinished calls are not known to run either.
      view.el.style.setProperty("--_spin", state && state.state !== "unknown" ? "running" : "paused");
      view.status.className = `status ${icon}`;
      setText(view.status, STATUS_ICON[icon] ?? "");
      setText(view.name, title || "Subagent");
      setText(view.doing, label);
      view.doing.title = label;
      view.stop.setAttribute("aria-label", `Stop ${title || "the subagent"}`);
      view.stop.hidden = !cancellable || !works;
      if (description !== shown?.description) view.aboutMd.update(description ?? "", false);
      view.about.hidden = !description;
      const model = configOptions.find((o) => o.type === "select" && o.category === "model");
      setText(view.model, model ? `${model.name}: ${choiceName(model)}` : "");
      view.model.hidden = !model;
    }
    updateLog(view.log, subagent.sessionId, subagent, works);
  }

  function logView(el: HTMLElement): LogView {
    return { el, views: new Map(), compactions: new Map(), subagents: new Map() };
  }

  function dropView(view: MessageView): void {
    view.md?.dispose();
    for (const [toolCallId, tv] of view.toolViews ?? []) {
      dropApp(tv);
      const key = toolKey(view.owner, toolCallId);
      if (toolCards.get(key) === tv) toolCards.delete(key);
    }
    list.unobserve(view.el);
    view.el.remove();
  }

  function dropCompaction(view: CompactionView): void {
    view.md.dispose();
    list.unobserve(view.el);
    view.el.remove();
  }

  function dropSubagent(view: SubagentView): void {
    view.aboutMd.dispose();
    clearLog(view.log);
    list.unobserve(view.el);
    view.el.remove();
  }

  function clearLog(log: LogView): void {
    for (const view of log.views.values()) dropView(view);
    for (const view of log.compactions.values()) dropCompaction(view);
    for (const view of log.subagents.values()) dropSubagent(view);
    log.views.clear();
    log.compactions.clear();
    log.subagents.clear();
  }

  /** Every Markdown view and diff of a log again, once the highlighter is there. */
  function refreshLog(log: LogView): void {
    for (const view of log.compactions.values()) view.md.refresh?.();
    for (const view of log.views.values()) {
      view.md?.refresh?.();
      for (const tv of view.toolViews?.values() ?? []) {
        if (tv.last?.diffs?.length) {
          tv.diffSrc = null;
          renderDiffs(tv, tv.last);
        }
      }
    }
    for (const view of log.subagents.values()) {
      view.aboutMd.refresh?.();
      refreshLog(view.log);
    }
  }

  /**
   * Shows a session's messages in order; a compaction and a subagent's card stand behind the message
   * they follow. `owner`: the subagent whose log it is, `null` for the chat's own.
   */
  function updateLog(
    log: LogView,
    owner: string | null,
    { messages, compactions }: Pick<AcpUiSubagent, "messages" | "compactions">,
    working: boolean,
  ): void {
    // One that has shown nothing, has none below it that did and whose state nobody knows is not
    // worth a card. Those of an earlier session (its agent could not go on with it) stay in the
    // chat's own log.
    const all = snapshot?.subagents ?? [];
    const worthACard = (s: AcpUiSubagent): boolean =>
      s.state !== null ||
      s.messages.length > 0 ||
      all.some((below) => below.parentSessionId === s.sessionId && worthACard(below));
    const subagents = all.filter(
      (s) => (owner === null ? !subagentOf(s.parentSessionId) : s.parentSessionId === owner) && worthACard(s),
    );
    const known = new Set(messages.map((m) => m.id));
    // First, so that what stays behind them has its place already.
    for (const [id, view] of log.views) {
      if (known.has(id)) continue;
      dropView(view);
      log.views.delete(id);
    }
    for (const [id, view] of log.compactions) {
      if (compactions.some((compaction) => compaction.id === id)) continue;
      dropCompaction(view);
      log.compactions.delete(id);
    }
    for (const [id, view] of log.subagents) {
      if (subagents.some((subagent) => subagent.sessionId === id)) continue;
      dropSubagent(view);
      log.subagents.delete(id);
    }
    let at = 0;
    const place = (el: HTMLElement) => {
      const there = log.el.children[at] ?? null;
      at++;
      if (there === el) return;
      // The page of a tool loads anew when its frame is moved the old way.
      const { moveBefore } = log.el as { moveBefore?: (el: Node, before: Node | null) => void };
      if (moveBefore && el.parentNode === log.el) moveBefore.call(log.el, el, there);
      else log.el.insertBefore(el, there);
    };
    // Before the first message, or its message is not there: at the top.
    const follows = (item: { after: string | null }, id: string | null) =>
      id === null ? item.after === null || !known.has(item.after) : item.after === id;
    const placeFollowers = (id: string | null) => {
      for (const compaction of compactions) {
        if (!follows(compaction, id)) continue;
        let view = log.compactions.get(compaction.id);
        if (!view) {
          view = compactionView();
          log.compactions.set(compaction.id, view);
          list.observe(view.el);
        }
        updateCompaction(view, compaction);
        place(view.el);
      }
      for (const subagent of subagents) {
        if (!follows(subagent, id)) continue;
        let view = log.subagents.get(subagent.sessionId);
        if (!view) {
          view = subagentView(subagent.sessionId);
          log.subagents.set(subagent.sessionId, view);
          list.observe(view.el);
        }
        updateSubagent(view, subagent);
        place(view.el);
      }
    };
    placeFollowers(null);
    const recipients = new Set<string | null | undefined>();
    messages.forEach((m, i) => {
      let view = log.views.get(m.id);
      if (!view) {
        if (m.role === "user") view = { owner, el: userView(m, null), message: m, streaming: false };
        else view = m.role === "session" ? sessionMessageView(owner) : assistantView(owner);
        log.views.set(m.id, view);
        list.observe(view.el);
        if (m.role === "user" && owner === null && !announced.has(m.id)) {
          announced.add(m.id);
          if (!replaying) emit("acp-message", { message: m });
        }
      } else if (m.role === "user" && view.message !== m) {
        // A replayed message may come in pieces.
        const el = userView(m, null);
        list.unobserve(view.el);
        list.observe(el);
        view.el.replaceWith(el);
        view.el = el;
        view.message = m;
      }
      if (m.role === "assistant") {
        updateAssistant(view, m, working && i === messages.length - 1 && m.stopReason === undefined);
      } else if (m.role === "session") {
        updateSessionMessage(view, m, !recipients.has(m.recipientSessionId));
        recipients.add(m.recipientSessionId);
      }
      place(view.el);
      placeFollowers(m.id);
    });
  }

  function render(): void {
    if (destroyed) return;
    const snap = snapshot;
    const messages = snap?.messages ?? [];
    const working = Boolean(preparing) || snap?.status === "streaming" || snap?.status === "connecting";

    const compactions = snap?.compactions ?? [];
    updateLog(mainLog, null, { messages, compactions }, snap?.status === "streaming");

    // Messages the agent has not taken yet.
    if (preparing !== shownPreparing || snap?.pending !== shownPending) {
      shownPreparing = preparing;
      shownPending = snap?.pending;
      pendingEl.replaceChildren(
        ...(preparing
          ? [
              userView(
                {
                  text: preparing.text,
                  images: preparing.images.map((u) => dataUrlImage(u)!).filter(Boolean),
                  resources: preparing.resources,
                },
                "",
              ),
            ]
          : []),
        ...(snap?.pending ?? []).map((p) =>
          userView(p, p.delivery === "queue" ? "Queued" : p.delivery === "steer" ? "Steering in" : ""),
        ),
      );
    }

    emptyEl.hidden =
      messages.length > 0 || compactions.length > 0 || Boolean(preparing) || (snap?.pending.length ?? 0) > 0;

    // What the agent is doing.
    const last = messages[messages.length - 1];
    const running =
      last?.role === "assistant"
        ? last.toolCalls.find((t) => t.status === "pending" || t.status === "in_progress")
        : undefined;
    const writing = last?.role === "assistant" && last.stopReason === undefined && Boolean(last.text) && !running;
    activityEl.hidden = !working || writing || pendingPermissions.size > 0;
    setText(
      activityLabel,
      preparing || snap?.status === "connecting" ? "Connecting…" : running ? `Running ${running.title}…` : "Thinking…",
    );

    const texts = [...notices, ...resourceNotices];
    texts.forEach((text, i) => {
      const el = noticesEl.children[i] as HTMLElement | undefined;
      if (el) setText(el, text);
      else noticesEl.append(h("div", { class: "notice", part: "notice", role: "status", text }));
    });
    while (noticesEl.children.length > texts.length) noticesEl.lastElementChild!.remove();
    if (snap?.notices !== shownNotices) {
      shownNotices = snap?.notices;
      agentNoticesEl.replaceChildren(...(snap?.notices ?? []).map(noticeView));
    }

    const error = localError ?? snap?.error ?? null;
    setText(errorEl, error ? `Error: ${error}` : "");
    errorEl.hidden = !error;
    if (error && error !== lastError) emit("acp-error", { message: error });
    lastError = error;
    // Below the log only what the user has to see or answer.
    messagesEl.hidden = Boolean(hideLog) && !error && pendingPermissions.size === 0;

    // Composer.
    const busy = working && (snap?.promptDelivery.length ?? 0) === 0;
    sendBtn.disabled = busy;
    sendBtn.textContent = working && !busy ? "Steer" : "Send";
    sendBtn.title = working && !busy ? "Send while the agent works: it reads the message at its next step" : "";
    stopBtn.hidden = snap?.status !== "streaming";
    argsRunBtn.disabled = busy;
    const commands = snap?.availableCommands ?? [];
    if (commands !== menuCommands) {
      menuCommands = commands;
      if (input.value.startsWith("/") && root.activeElement === input) updateMenu();
    }
    const u = usageLine(snap?.usage ?? null, snap?.context ?? null, snap?.quota?.pools ?? []);
    usageEl.textContent = u.text;
    usageEl.title = u.title;
    const page = quotaPage(snap?.quota?.pools ?? []);
    usagePageEl.hidden = !page;
    if (page) {
      usagePageEl.href = page.url;
      usagePageEl.title = `${page.label}: open the usage page (${page.url})`;
    } else {
      usagePageEl.removeAttribute("href");
    }

    renderVoice();
    renderOptions();
    renderConnection();
    list.follow();
  }

  // ----- sending ---------------------------------------------------------------------------
  const agentName = () => snapshot?.agentInfo?.title ?? snapshot?.agentInfo?.name ?? "This agent";

  /** Says (notice + event) that a resource did not go to the agent as an embedded resource. */
  function fallback(
    r: { uri: string; name: string; source: "resource" | "context" | "attachment" },
    sentAs: "text" | "image" | "omitted",
    reason: string,
    notice: string,
  ): void {
    if (!resourceNotices.includes(notice)) resourceNotices.push(notice);
    emit("acp-context-fallback", { uri: r.uri, name: r.name, source: r.source, sentAs, reason });
  }

  /**
   * A resource as a content block: embedded for an agent with `embeddedContext`; otherwise as text
   * (or an image), with a notice. The `_meta` lets the chat show it as a chip, not as text.
   */
  function resourceBlock(r: OutgoingResource, caps: AgentCapabilities | null | undefined): ContentBlock {
    const _meta = { [RESOURCE_META_KEY]: { uri: r.uri, name: r.name } };
    const prompt = caps?.session?.prompt;
    if (prompt?.embeddedContext) return { type: "resource", resource: r.contents, _meta };
    const agent = agentName();
    const reason = `${agent} doesn't accept embedded resources (no embeddedContext)`;
    const head = `[Resource: ${r.name} <${r.uri}>]`;
    const c = r.contents;
    if ("text" in c) {
      fallback(r, "text", reason, `${agent} doesn't accept embedded resources, so “${r.name}” was sent as text.`);
      return { type: "text", text: `${head}\n${c.text}`, _meta };
    }
    const mimeType = c.mimeType ?? "application/octet-stream";
    if (mimeType.startsWith("image/") && prompt?.image) {
      fallback(r, "image", reason, `${agent} doesn't accept embedded resources, so “${r.name}” was sent as an image.`);
      return { type: "image", data: c.blob, mimeType, uri: r.uri, _meta };
    }
    fallback(
      r,
      "omitted",
      reason,
      `${agent} doesn't accept embedded resources, so the content of “${r.name}” (${mimeType}) was not sent.`,
    );
    return {
      type: "text",
      text: `${head}\n(${mimeType} content, not sent: this client can't pass it to the agent)`,
      _meta,
    };
  }

  async function send(text: string): Promise<boolean> {
    const raw = text.trim();
    return sendContent(raw ? [{ type: "text", text: raw }] : []);
  }

  /** Sends what the user wrote; a message that could not be sent goes back into the composer. */
  async function submit(text: string): Promise<void> {
    if (!(await send(text))) putBack(text);
  }

  /** Behind what is in the input by now, so typing on is not disturbed. */
  function putBack(text: string): void {
    if (destroyed || !text.trim()) return;
    const { value, selectionStart, selectionEnd } = input;
    if (!value.trim()) input.value = text;
    else {
      input.value = `${value.trimEnd()}\n\n${text}`;
      input.setSelectionRange(selectionStart, selectionEnd);
    }
    autosize();
  }

  /**
   * Sends a message: `content` plus the attachments, page context and attached resources. `false`
   * when the agent did not get it: attachments and resources are back in the composer then.
   */
  async function sendContent(content: ContentBlock[]): Promise<boolean> {
    if (destroyed) return true;
    const picked = attached.splice(0);
    const pickedFiles = composerFiles.splice(0);
    const pickedImages = composerImages.splice(0);
    renderAttached();
    const boxes = attachBoxes.filter(({ box }) => box.checked);
    if (
      content.length === 0 &&
      picked.length === 0 &&
      pickedFiles.length === 0 &&
      pickedImages.length === 0 &&
      boxes.length === 0
    ) {
      return true;
    }
    if (!(await undelivered(content, picked, pickedFiles, pickedImages, boxes))) return true;
    for (const { box } of boxes) box.checked = true;
    for (const r of picked) if (!attached.some((a) => a.uri === r.uri)) attached.push(r);
    composerFiles.unshift(...pickedFiles);
    composerImages.unshift(...pickedImages);
    renderAttached();
    return false;
  }

  /** Sends the message and says whether it failed; not when it was withdrawn or its conversation is gone. */
  async function undelivered(
    content: ContentBlock[],
    picked: readonly PageResource[],
    pickedFiles: readonly ComposerFile[],
    pickedImages: readonly ComposerImage[],
    boxes: typeof attachBoxes,
  ): Promise<boolean> {
    const current = conversation;
    if (settingsOpen && ready()) {
      settingsOpen = false;
      syncSettingsForm();
    }
    const images: string[] = [];
    const imageNames: string[] = [];
    for (const img of pickedImages) {
      if (!dataUrlImage(img.dataUrl)) continue;
      images.push(img.dataUrl);
      imageNames.push(img.name);
    }
    for (const { attachment, box } of boxes) {
      box.checked = false;
      try {
        const url = await attachment.capture();
        if (current !== conversation) return false;
        if (!url || !dataUrlImage(url)) continue;
        images.push(url);
        imageNames.push(attachment.label);
      } catch {
        if (current !== conversation) return false;
        // a failed capture just isn't attached
      }
    }
    let context: string | ChatContextResource | null | undefined;
    try {
      context = await options.getContext?.();
    } catch {
      context = null;
    }
    if (current !== conversation) return false;
    const outgoing: OutgoingResource[] = [];
    let contextText: string | null = null;
    if (typeof context === "string") contextText = context || null;
    else if (context && typeof context === "object" && typeof context.uri === "string") {
      outgoing.push({
        uri: context.uri,
        name: context.name ?? context.uri,
        source: "context",
        contents: contextContents(context),
      });
    }
    for (const f of pickedFiles) {
      outgoing.push({ uri: f.uri, name: f.name, source: "resource", contents: f.contents });
    }
    for (const r of picked) {
      try {
        const contents = await readPageResource(r);
        if (current !== conversation) return false;
        outgoing.push({ uri: r.uri, name: r.name, source: "resource", contents });
      } catch (err) {
        if (current !== conversation) return false;
        const reason = errorText(err);
        fallback(
          { ...r, source: "resource" },
          "omitted",
          reason,
          `“${r.name}” could not be read, so it was not sent: ${reason}`,
        );
      }
    }
    const head: ContentBlock[] = [...content];
    if (contextText) head.push({ type: "text", text: contextText });
    const imageBlocks: ContentBlock[] = images.map((url) => ({ type: "image", ...dataUrlImage(url)! }));
    if (head.length === 0 && outgoing.length === 0 && imageBlocks.length === 0) {
      render();
      return false;
    }

    localError = null;
    const shownText = head
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    const shown = {
      text: shownText,
      images: [
        ...head
          .filter((b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image")
          .map((b) => `data:${b.mimeType};base64,${b.data}`),
        ...images,
      ],
      resources: outgoing.map((r) => ({ uri: r.uri, name: r.name })),
    };
    // Connected first: what the agent takes is only known then, and a store that is reset before
    // (settings, fetch, a new tool) has not sent anything, so the message goes to the next one.
    let s: AcpSessionStore | null = null;
    for (let tries = 0; !s; tries++) {
      if (resuming || !store?.isConnected) preparing = shown;
      render();
      list.toEnd();
      if (resuming) await resuming;
      if (current !== conversation) return false;
      const attempt = generation;
      let error: unknown;
      try {
        const next = await ensureStore();
        await next.connect();
        if (attempt === generation) s = next;
      } catch (err) {
        error = err;
      }
      if (current !== conversation) return false;
      if (!s && (attempt === generation || tries === MAX_RESETS)) {
        if (preparing === shown) preparing = null;
        if (attempt !== generation) localError = "The connection was reset each time before the message was sent.";
        else if (!store) localError = errorText(error); // else the store shows it
        render();
        return true;
      }
    }
    const gen = generation;
    const caps = s.getSnapshot().agentCapabilities;
    const takesImages = Boolean(caps?.session?.prompt?.image);
    if (!takesImages) {
      for (const name of [...head.filter((b) => b.type === "image").map(() => "Image"), ...imageNames]) {
        const reason = `${agentName()} doesn't accept images`;
        fallback({ uri: "", name, source: "attachment" }, "omitted", reason, `${reason}, so “${name}” was not sent.`);
      }
    }
    const blocks = [
      ...head.filter((b) => takesImages || b.type !== "image"),
      ...outgoing.map((r) => resourceBlock(r, caps)),
      ...(takesImages ? imageBlocks : []),
    ];
    if (preparing === shown) preparing = null;
    if (blocks.length === 0) {
      render();
      return false; // there is nothing in it that this agent takes
    }
    const sending = s.send(blocks);
    render();
    list.toEnd();
    const sent = await sending;
    if (sent) ghost?.learn(content.length === 1 && content[0]?.type === "text" ? content[0].text : undefined);
    return !sent && gen === generation && s.getSnapshot().error !== null;
  }

  // ----- prompts and resources -------------------------------------------------------------
  function setCaret(pos: number): void {
    input.setSelectionRange(pos, pos);
  }

  function closeMenu(): void {
    menu = null;
    menuEl.hidden = true;
    menuEl.replaceChildren();
    input.removeAttribute("aria-activedescendant");
  }

  /** Opens, updates or closes the `/` and `@` menu for the text before the caret. */
  function updateMenu(): void {
    const value = input.value;
    if (menuDismissed !== null && menuDismissed !== value) menuDismissed = null;
    const caret = input.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    let next: Omit<MenuState, "active"> | null = null;
    const slash = menuDismissed === null ? /^\/(\S*)$/.exec(before) : null;
    const at = menuDismissed === null && !slash ? /(?:^|\s)@(\S*)$/.exec(before) : null;
    if (slash) {
      const query = slash[1]!;
      const ranked: { item: MenuItem; score: number; order: number }[] = [];
      for (const prompt of pageTools.prompts.values()) {
        const score = matchScore(query, prompt.name, prompt.title, prompt.description);
        if (score >= 0) ranked.push({ item: { kind: "prompt", prompt }, score, order: 0 });
      }
      for (const command of snapshot?.availableCommands ?? []) {
        const score = matchScore(query, command.name, command.description);
        if (score >= 0) ranked.push({ item: { kind: "command", command }, score, order: 1 });
      }
      ranked.sort((x, y) => x.score - y.score || x.order - y.order);
      const end = /\s/.exec(value)?.index ?? value.length;
      if (ranked.length) next = { kind: "slash", start: 0, end, items: ranked.map((r) => r.item) };
    } else if (at) {
      const query = at[1]!;
      const ranked: { item: MenuItem; score: number }[] = [];
      for (const resource of pageTools.resources.values()) {
        if (attached.some((a) => a.uri === resource.uri)) continue;
        const score = matchScore(query, resource.name, resource.title, resource.uri, resource.description);
        if (score >= 0) ranked.push({ item: { kind: "resource", resource }, score });
      }
      ranked.sort((x, y) => x.score - y.score);
      const after = /^\S*/.exec(value.slice(caret))![0].length;
      if (ranked.length)
        next = { kind: "at", start: caret - query.length - 1, end: caret + after, items: ranked.map((r) => r.item) };
    }
    if (!next) {
      closeMenu();
      return;
    }
    // Keep the highlighted entry when it is still offered.
    const current = menu?.items[menu.active];
    const same = (x: MenuItem) =>
      current !== undefined &&
      x.kind === current.kind &&
      (x.kind === "prompt"
        ? x.prompt === (current as typeof x).prompt
        : x.kind === "command"
          ? x.command === (current as typeof x).command
          : x.resource === (current as typeof x).resource);
    menu = { ...next, active: Math.max(0, next.items.findIndex(same)) };
    renderMenu();
  }

  function renderMenu(): void {
    const m = menu;
    if (!m) return;
    menuEl.replaceChildren(
      ...m.items.map((item, i) => {
        let name: string;
        let tag: string;
        let desc: string | undefined;
        let hint: string | undefined;
        if (item.kind === "prompt") {
          name = `/${item.prompt.name}`;
          tag = "page";
          desc = item.prompt.description ?? item.prompt.title;
          hint =
            (item.prompt.arguments ?? []).map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(" ") ||
            undefined;
        } else if (item.kind === "command") {
          name = `/${item.command.name}`;
          tag = item.command.type === "skill" ? "skill" : "agent";
          desc = item.command.description;
          hint = item.command.type === "command" ? (item.command.input?.hint ?? undefined) : undefined;
        } else {
          name = item.resource.title ?? item.resource.name;
          tag = "resource";
          desc = item.resource.description;
          hint = item.resource.uri;
        }
        return h(
          "div",
          {
            class: `menu-item${i === m.active ? " active" : ""}`,
            role: "option",
            id: `acp-menu-${i}`,
            "aria-selected": String(i === m.active),
            onmousedown: (e: Event) => e.preventDefault(), // keeps the focus in the input
            onclick: () => choose(i),
          },
          h("span", { class: "menu-name", text: name }),
          hint ? h("span", { class: "menu-hint", text: hint }) : null,
          h("span", { class: `menu-tag ${tag}`, text: tag }),
          desc ? h("span", { class: "menu-desc", text: desc }) : null,
        );
      }),
    );
    menuEl.hidden = false;
    input.setAttribute("aria-activedescendant", `acp-menu-${m.active}`);
    const active = menuEl.children[m.active] as HTMLElement | undefined;
    active?.scrollIntoView?.({ block: "nearest" });
  }

  function choose(index: number): void {
    const m = menu;
    const item = m?.items[index];
    if (!m || !item) return;
    closeMenu();
    const value = input.value;
    if (item.kind === "resource") {
      input.value = value.slice(0, m.start) + value.slice(m.end);
      setCaret(m.start);
      attachResource(item.resource);
    } else if (item.kind === "command") {
      // Agent commands are text the agent reads: `/name args`.
      const rest = value.slice(m.end).replace(/^\s+/, "");
      input.value = `/${item.command.name} ${rest}`;
      setCaret(item.command.name.length + 2);
    } else {
      const rest = value.slice(m.end).trim();
      input.value = rest ? `/${item.prompt.name} ${rest}` : `/${item.prompt.name}`;
      autosize();
      input.focus();
      composer.requestSubmit(); // runs it, or asks for its arguments (focusing them)
      return;
    }
    autosize();
    input.focus();
  }

  function attachResource(resource: PageResource): void {
    if (!attached.some((a) => a.uri === resource.uri)) attached.push(resource);
    renderAttached();
    emit("acp-resource-attached", { resource });
  }

  function detachResource(uri: string): void {
    const i = attached.findIndex((a) => a.uri === uri);
    if (i < 0) return;
    attached.splice(i, 1);
    renderAttached();
  }

  function removeComposerImage(id: number): void {
    const i = composerImages.findIndex((img) => img.id === id);
    if (i < 0) return;
    composerImages.splice(i, 1);
    renderAttached();
  }

  function removeComposerFile(id: number): void {
    const i = composerFiles.findIndex((f) => f.id === id);
    if (i < 0) return;
    composerFiles.splice(i, 1);
    renderAttached();
  }

  function noteAttachmentIssue(message: string): void {
    if (!resourceNotices.includes(message)) resourceNotices.push(message);
    render();
    list.toEnd();
  }

  async function addComposerFiles(files: readonly File[]): Promise<void> {
    if (!allowFileAttachments || destroyed || files.length === 0) return;
    for (const file of files) {
      if (destroyed) return;
      const label = file.name || "pasted file";
      const kind = classifyFile(file);
      if (!kind) {
        noteAttachmentIssue(
          `“${label}” cannot be attached: only PNG, JPEG, WebP, GIF, PDF, and text/code files are supported.`,
        );
        continue;
      }
      if (file.size === 0) {
        noteAttachmentIssue(`“${label}” is empty, so it was not attached.`);
        continue;
      }
      const limit =
        kind.kind === "image"
          ? MAX_COMPOSER_IMAGE_BYTES
          : kind.kind === "pdf"
            ? MAX_COMPOSER_PDF_BYTES
            : MAX_COMPOSER_TEXT_BYTES;
      if (file.size > limit) {
        noteAttachmentIssue(`“${label}” is too large to attach (max ${Math.round(limit / (1024 * 1024))} MB).`);
        continue;
      }
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await file.arrayBuffer());
      } catch (err) {
        if (destroyed) return;
        noteAttachmentIssue(`“${label}” could not be read: ${errorText(err)}`);
        continue;
      }
      if (destroyed) return;
      const id = ++composerAttachmentSeq;
      if (kind.kind === "image") {
        const name = file.name || `image-${id}.${kind.mimeType.split("/")[1] ?? "png"}`;
        composerImages.push({ id, name, dataUrl: `data:${kind.mimeType};base64,${bytesToBase64(bytes)}` });
      } else if (kind.kind === "pdf") {
        const name = file.name || `document-${id}.pdf`;
        const uri = `attachment:///${id}/${encodeURIComponent(name)}`;
        composerFiles.push({
          id,
          name,
          uri,
          mimeType: kind.mimeType,
          contents: { uri, mimeType: kind.mimeType, blob: bytesToBase64(bytes) },
        });
      } else {
        if (bytes.includes(0)) {
          noteAttachmentIssue(`“${label}” appears to be binary, so it was not attached as text.`);
          continue;
        }
        const name = file.name || `file-${id}.txt`;
        const uri = `attachment:///${id}/${encodeURIComponent(name)}`;
        const text = new TextDecoder("utf-8").decode(bytes);
        composerFiles.push({
          id,
          name,
          uri,
          mimeType: kind.mimeType,
          contents: { uri, mimeType: kind.mimeType, text },
        });
      }
      renderAttached();
    }
  }

  function renderAttached(): void {
    imagesEl.replaceChildren(
      ...composerImages.map((img) =>
        h(
          "span",
          { class: "img-chip", part: "image-chip", title: img.name },
          h(
            "button",
            {
              type: "button",
              class: "img-thumb",
              title: `Preview ${img.name}`,
              "aria-label": `Preview ${img.name}`,
              onclick: () => openLightbox(img.dataUrl, img.name),
            },
            h("img", { src: img.dataUrl, alt: img.name }),
          ),
          h("button", {
            type: "button",
            class: "img-remove",
            title: "Remove",
            "aria-label": `Remove ${img.name}`,
            text: "✕",
            onclick: () => {
              removeComposerImage(img.id);
              input.focus();
            },
          }),
        ),
      ),
    );
    imagesEl.hidden = composerImages.length === 0;
    attachedEl.replaceChildren(
      ...attached.map((r) =>
        h(
          "span",
          { class: "res-chip", part: "resource-chip", title: r.description ? `${r.uri}\n${r.description}` : r.uri },
          h("span", { class: "res-name", text: r.title ?? r.name }),
          h("button", {
            type: "button",
            class: "res-remove",
            title: "Remove",
            "aria-label": `Remove ${r.title ?? r.name}`,
            text: "✕",
            onclick: () => {
              detachResource(r.uri);
              input.focus();
            },
          }),
        ),
      ),
      ...composerFiles.map((f) =>
        h(
          "span",
          { class: "res-chip file-chip", part: "file-chip", title: `${f.name} (${f.mimeType})` },
          h("span", { class: "res-name", text: f.name }),
          h("button", {
            type: "button",
            class: "res-remove",
            title: "Remove",
            "aria-label": `Remove ${f.name}`,
            text: "✕",
            onclick: () => {
              removeComposerFile(f.id);
              input.focus();
            },
          }),
        ),
      ),
    );
    attachedEl.hidden = attached.length === 0 && composerFiles.length === 0;
  }

  /** A typed `/name rest` naming a page prompt. */
  function typedPrompt(text: string): { prompt: PagePrompt; rest: string } | null {
    const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    const prompt = m ? pageTools.prompts.get(m[1]!) : undefined;
    return prompt ? { prompt, rest: m![2]?.trim() ?? "" } : null;
  }

  function openArgs(prompt: PagePrompt, values: Record<string, string>, extra = ""): void {
    const inputs = new Map<string, HTMLInputElement>();
    const fields = (prompt.arguments ?? []).map((a) => {
      const el = h("input", {
        type: "text",
        spellcheck: "false",
        placeholder: a.description ?? "",
        "aria-label": a.name,
      });
      el.value = values[a.name] ?? "";
      inputs.set(a.name, el);
      return h("label", { class: "field" }, h("span", { text: a.required ? a.name : `${a.name} (optional)` }), el);
    });
    argsState = { prompt, inputs, extra };
    argsEl.replaceChildren(
      h(
        "div",
        { class: "prompt-args-head" },
        h("span", { class: "menu-name", text: `/${prompt.name}` }),
        prompt.description ? h("span", { class: "menu-desc", text: prompt.description }) : null,
      ),
      ...fields,
      h("div", { class: "row" }, argsCancelBtn, argsRunBtn),
    );
    argsEl.hidden = false;
    const first = [...inputs.values()].find((el) => !el.value) ?? inputs.values().next().value;
    first?.focus();
  }

  function closeArgs(): void {
    argsState = null;
    argsEl.hidden = true;
    argsEl.replaceChildren();
  }

  function submitArgs(): void {
    const state = argsState;
    if (!state) return;
    const args = Object.fromEntries([...state.inputs].map(([k, el]) => [k, el.value.trim()]));
    const missing = missingPromptArguments(state.prompt, args);
    for (const [k, el] of state.inputs) el.toggleAttribute("aria-invalid", missing.includes(k));
    if (missing.length) {
      state.inputs.get(missing[0]!)?.focus();
      return;
    }
    if (argsRunBtn.disabled) return;
    closeArgs();
    input.focus();
    void runPrompt(state.prompt, args, state.extra).then((sent) => {
      if (!sent && !destroyed && !argsState) openArgs(state.prompt, args, state.extra);
    });
  }

  /** Fills in a page prompt and sends it (with `extra` text the user typed after it). */
  async function runPrompt(prompt: PagePrompt, args: Record<string, string>, extra = ""): Promise<boolean> {
    const current = conversation;
    let content: ContentBlock[];
    try {
      content = await renderPagePrompt(prompt, args);
    } catch (err) {
      if (current !== conversation) return true;
      localError = `Prompt /${prompt.name} failed: ${errorText(err)}`;
      render();
      return false;
    }
    if (current !== conversation) return true;
    if (extra) content = [...content, { type: "text", text: extra }];
    emit("acp-prompt-run", { name: prompt.name, arguments: args, content });
    return sendContent(content);
  }

  /** Runs a typed page prompt, or asks for its arguments first; `false` when it must wait. */
  function startPrompt(prompt: PagePrompt, rest: string, typed: string): boolean {
    const declared = prompt.arguments ?? [];
    const values: Record<string, string> = {};
    let extra = "";
    if (declared.length === 0) extra = rest;
    else if (rest) values[declared[0]!.name] = rest;
    if (declared.length > 1 || missingPromptArguments(prompt, values).length > 0) {
      openArgs(prompt, values);
      return true;
    }
    if (sendBtn.disabled) return false;
    void runPrompt(prompt, values, extra).then((sent) => sent || putBack(typed));
    return true;
  }

  // ----- events ----------------------------------------------------------------------------
  settingsBtn.addEventListener("click", () => {
    settingsOpen = !settingsOpen;
    syncSettingsForm();
  });
  configureBtn.addEventListener("click", () => {
    settingsOpen = !settingsOpen;
    syncSettingsForm();
  });
  newBtn.addEventListener("click", () => {
    const had = Boolean(store);
    endConversation();
    if (had || ready()) warmUp();
    input.focus();
  });
  if (log) logBtn.addEventListener("click", () => toggleLog(log));
  closeBtn.addEventListener("click", () => chat.close());
  modeSelect.addEventListener("change", () => {
    settings.mode = modeSelect.value as AcpChatMode;
    syncSettingsForm();
    if (settings.mode === "bridge") void probeBridgeHealth();
  });
  providerSelect.addEventListener("change", () => {
    settings.provider = providerSelect.value;
    const p = preset();
    if (p && !p.custom) {
      settings.baseUrl = p.baseUrl;
      settings.model = p.defaultModel;
    } else if (p?.custom) {
      settings.model = ""; // another server's model means nothing here
    }
    syncSettingsForm();
  });
  settingsForm.addEventListener("submit", (e) => {
    e.preventDefault();
    readSettingsForm();
    saveSettings(storage, storageKey, settings);
    disposeStore();
    settingsOpen = false;
    syncSettingsForm();
    if (ready()) {
      ensureStore()
        .then((s) => s.connect())
        .catch((err) => {
          if (err instanceof ConnectionReset) return;
          if (!store) localError = errorText(err);
          render();
        });
    }
  });
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard?.writeText(bridgeCmd.textContent ?? "");
      copyBtn.textContent = "Copied";
      setTimeout(() => (copyBtn.textContent = "Copy command"), 1200);
    } catch {
      // clipboard blocked: the command is selectable
    }
  });
  probeBtn.addEventListener("click", () => void probeBridgeHealth());
  stopBtn.addEventListener("click", () => void chat.cancel());
  voiceBtn.addEventListener("click", () => {
    if (!voice) return void startCall();
    endCall();
    render();
  });
  composer.addEventListener("submit", (e) => {
    e.preventDefault();
    closeMenu();
    const text = input.value;
    const typed = typedPrompt(text);
    if (typed) {
      if (startPrompt(typed.prompt, typed.rest, text)) {
        input.value = "";
        autosize();
      }
      return;
    }
    if (sendBtn.disabled) return;
    input.value = "";
    autosize();
    void submit(text);
  });
  const autosize = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight + 2, 200)}px`;
    ghost?.sync();
  };
  input.addEventListener("input", () => {
    autosize();
    updateMenu();
  });
  input.addEventListener("click", updateMenu);
  input.addEventListener("blur", closeMenu);
  if (allowFileAttachments) {
    input.addEventListener("paste", (e) => {
      const files = filesFromTransfer(e.clipboardData);
      if (files.length === 0) return;
      const plain = e.clipboardData?.getData?.("text/plain") ?? "";
      if (!plain) e.preventDefault();
      void addComposerFiles(files);
    });
    composer.addEventListener("dragover", (e) => {
      if (!transferHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      composer.classList.add("drag-over");
    });
    composer.addEventListener("dragleave", (e) => {
      if (!composer.contains(e.relatedTarget as Node | null)) composer.classList.remove("drag-over");
    });
    composer.addEventListener("drop", (e) => {
      composer.classList.remove("drag-over");
      const files = filesFromTransfer(e.dataTransfer);
      if (files.length === 0) return;
      e.preventDefault();
      void addComposerFiles(files);
    });
    attachFileBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const files = Array.from(fileInput.files ?? []);
      fileInput.value = "";
      if (files.length > 0) void addComposerFiles(files);
    });
  }
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (menu) {
      const n = menu.items.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        menu.active = (menu.active + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
        renderMenu();
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        choose(menu.active);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        menuDismissed = input.value;
        closeMenu();
        return;
      }
    }
    if (ghost?.handleKey(e)) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat) composer.requestSubmit();
    }
  });
  argsRunBtn.addEventListener("click", submitArgs);
  argsCancelBtn.addEventListener("click", () => {
    closeArgs();
    input.focus();
  });
  argsEl.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    // Enter in an argument runs the prompt (and never submits the composer form).
    if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
      e.preventDefault();
      submitArgs();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeArgs();
      input.focus();
    }
  });
  lightbox.addEventListener("click", () => lightbox.close());
  lightbox.addEventListener("close", () => lightboxImg.removeAttribute("src"));

  // ----- handle ----------------------------------------------------------------------------
  const chat: AcpChat = {
    element: host,
    shadowRoot: root,
    get store() {
      return store;
    },
    get settings() {
      return { ...settings };
    },
    get toolsAvailable() {
      return toolsAvailable;
    },
    get isOpen() {
      return isOpen;
    },
    async send(text) {
      await send(text);
    },
    async cancel() {
      await store?.cancel();
    },
    newSession() {
      endConversation();
    },
    async resume(sessionId, resumeOptions) {
      if (destroyed) return;
      endConversation();
      const gen = generation;
      const attempt = (async () => {
        const s = await ensureStore();
        if (destroyed || gen !== generation) throw new ConnectionReset();
        replaying = true;
        await s.resume(sessionId, { replayFrom: { type: "start" }, ...resumeOptions });
        if (destroyed || gen !== generation) throw new ConnectionReset();
        render();
        replaying = false; // in the same step: an update in between would not be drawn
      })().finally(() => {
        if (gen === generation) replaying = false;
      });
      // A message sent meanwhile waits: it goes to this session or, when that fails, to a new one.
      const settled = attempt.then(
        () => {},
        () => {
          if (gen === generation) disposeStore();
        },
      );
      resuming = settled;
      await settled;
      if (resuming === settled) resuming = null;
      list.toEnd();
      await attempt;
    },
    async connect() {
      if (destroyed) return;
      await resuming;
      if (destroyed) return;
      const gen = generation;
      let s: AcpSessionStore;
      try {
        s = await ensureStore();
      } catch (err) {
        if (err instanceof ConnectionReset) return;
        throw err;
      }
      if (destroyed || gen !== generation || s !== store) return;
      await s.connect();
    },
    open() {
      if (isOpen) return;
      isOpen = true;
      host.toggleAttribute("open", true);
      emit("acp-open");
      setTimeout(() => input.focus(), 30);
      if (settings.mode === "byok") warmUp();
    },
    close() {
      if (!isOpen) return;
      isOpen = false;
      endCall(); // the button to hang up is hidden with the chat
      render();
      host.toggleAttribute("open", false);
      emit("acp-close");
    },
    toggle() {
      if (isOpen) chat.close();
      else chat.open();
    },
    setSystemPrompt(prompt) {
      systemPrompt = prompt;
    },
    addTool(tool) {
      pageTools.tools.set(tool.name, tool);
      // A session that hasn't started talking yet picks the tool up at once.
      if (isFresh()) disposeStore();
      return () => {
        if (pageTools.tools.get(tool.name) === tool) pageTools.tools.delete(tool.name);
      };
    },
    addPrompt(prompt) {
      pageTools.prompts.set(prompt.name, prompt);
      // The page's MCP server answers from the live lists; a fresh session without it gets it.
      if (!pageServed && isFresh()) disposeStore();
      if (menu) updateMenu();
      return () => {
        if (pageTools.prompts.get(prompt.name) !== prompt) return;
        pageTools.prompts.delete(prompt.name);
        if (argsState?.prompt === prompt) closeArgs();
        if (menu) updateMenu();
      };
    },
    addResource(resource) {
      pageTools.resources.set(resource.uri, resource);
      if (!pageServed && isFresh()) disposeStore();
      if (menu) updateMenu();
      return () => {
        if (pageTools.resources.get(resource.uri) !== resource) return;
        pageTools.resources.delete(resource.uri);
        detachResource(resource.uri);
        if (menu) updateMenu();
      };
    },
    updateSettings(patch) {
      Object.assign(settings, patch);
      saveChangedSettings(storage, storageKey, settings, Object.keys(patch) as (keyof AcpChatSettings)[]);
      disposeStore();
      syncSettingsForm();
    },
    showSettings(show = !settingsOpen) {
      settingsOpen = show;
      syncSettingsForm();
    },
    setFetch(next) {
      fetchImpl = next;
      disposeStore();
    },
    mountLog(element) {
      if (!log) throw new Error("mountLog() needs the chat's `debug` option: without it nothing is recorded");
      return destroyed ? () => {} : showLog(element, log);
    },
    focus() {
      input.focus();
    },
    destroy() {
      if (destroyed) return;
      endConversation();
      destroyed = true;
      composerImages.length = 0;
      composerFiles.length = 0;
      offHighlight?.();
      list.disconnect();
      for (const remove of shownLogs) remove();
      logWindow?.close();
      ghost?.dispose();
      ghost = null;
      root.replaceChildren();
    },
  };

  const offHighlight = highlighter?.onLoad(() => {
    refreshLog(mainLog);
  });

  // ----- ghost text (optional: loaded only with the `ghost` option) -------------------------
  if (options.ghost) {
    const opts = options.ghost;
    import("./ghost.js")
      .then((m) => {
        if (destroyed) return;
        ghost = m.attachGhostText(opts, {
          input,
          storage,
          storageKey,
          settingsSlot: ghostSlot,
          // Not while a turn runs (a parallel paid request, rate limits), nor with a menu open.
          idle: () =>
            !menu && !argsState && !preparing && snapshot?.status !== "streaming" && snapshot?.status !== "connecting",
          messages: () =>
            (snapshot?.messages ?? []).flatMap(({ role, text }) => (role === "session" ? [] : [{ role, text }])),
          emit,
          // The user's BYOK provider, in BYOK mode only (other modes have no key to use).
          byok: () =>
            settings.mode === "byok" && ready()
              ? { ...byokConnection(settings), preset: preset(), ...(fetchImpl ? { fetch: fetchImpl } : {}) }
              : null,
          setting: {
            get: () => settings.ghostText,
            set: (on) => {
              settings.ghostText = on;
              saveChangedSettings(storage, storageKey, settings, ["ghostText"]);
            },
          },
        });
      })
      .catch((err) => console.debug("acp-web: ghost text could not load", err));
  }

  syncSettingsForm();
  render();
  if (isOpen && settings.mode === "byok") warmUp();
  return chat;
}
