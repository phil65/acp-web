import { createByokTransport, type ByokAcpAgentOptions } from "../byok-agent.js";
import type { CollectedToolCall } from "../client.js";
import type {
  AcpTransport,
  ContentBlock,
  FetchLike,
  Implementation,
  McpHandlerLike,
  Meta,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
} from "../protocol.js";
import { AcpSessionStore, type AcpSessionSnapshot, type AcpUiMessage } from "../session-store.js";
import { createHttpSseTransport, createWebSocketTransport } from "../transports.js";
import { VERSION } from "../version.js";
import { formatTurnUsage, usageLine } from "./format.js";
import {
  createMarkdownView,
  type HighlightCode,
  type MarkdownRendererFactory,
  type MarkdownView,
} from "./markdown.js";
import { createPageToolServer, type PageTool } from "./page-tools.js";
import { renderDiffView, type DiffRenderer } from "./diff.js";
import { createLazyHighlighter, type HighlightOptions } from "./highlight.js";
import {
  DEFAULT_PROVIDERS,
  bridgeSessionCwd,
  defaultBridgeCommand,
  defaultSettings,
  findPreset,
  keyRequired,
  loadSettings,
  probeBridge,
  saveSettings,
  settingsReady,
  type AcpChatMode,
  type AcpChatSettings,
  type ProviderPreset,
  type SettingsStorage,
} from "./settings.js";
import { CHAT_CSS } from "./styles.js";

/** Renders a tool call's own content (e.g. a preview) into `element`, again on every update. */
export type ToolRenderer = (ctx: { toolCall: CollectedToolCall; element: HTMLElement; chat: AcpChat }) => void;

/** A composer toggle that attaches an image to the next message (e.g. a screenshot of a canvas). */
export interface ChatAttachment {
  label: string;
  title?: string;
  /** Returns the image as a `data:image/…;base64,…` URL, or nothing to attach. */
  capture(): string | null | undefined | Promise<string | null | undefined>;
}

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
  mcpServers?: Record<string, McpHandlerLike> | (() => Record<string, McpHandlerLike> | Promise<Record<string, McpHandlerLike>>);
  /** Name of the page tools' MCP server. Default `"page"`. */
  toolServerName?: string;
  /** Text added to each message (e.g. what is selected on the page). Shown in the message too. */
  getContext?: () => string | null | undefined | Promise<string | null | undefined>;
  /** Composer toggles that attach an image to the next message. */
  attachments?: ChatAttachment[];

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
  /** App name sent to OpenRouter (`X-Title`). Default: the title. */
  appName?: string;
  /** `clientInfo` of the ACP connection. */
  clientInfo?: Implementation;
  /** More `createByokTransport` options (e.g. `maxSteps`, `temperature`). */
  byokOptions?: Partial<Omit<ByokAcpAgentOptions, "apiKey" | "model" | "baseUrl" | "provider" | "fetch">>;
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
  /** Answers permission requests yourself; default: the chat asks the user. */
  onPermissionRequest?: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse>;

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
  /** Load images linked in the agent's Markdown. Default `false`. */
  allowRemoteImages?: boolean;
  /** Custom rendering for tool calls, by tool name (`"*"`: any tool). */
  toolRenderers?: Record<string, ToolRenderer>;
}

/** Events the chat dispatches on its element (`bubbles`, `composed`). */
export interface AcpChatEventMap {
  "acp-message": CustomEvent<{ message: AcpUiMessage }>;
  "acp-tool-call": CustomEvent<{ toolCall: CollectedToolCall }>;
  "acp-tool-result": CustomEvent<{ toolCall: CollectedToolCall }>;
  "acp-turn-end": CustomEvent<{ message: AcpUiMessage; stopReason: string }>;
  "acp-error": CustomEvent<{ message: string }>;
  "acp-connect": CustomEvent<{ snapshot: AcpSessionSnapshot }>;
  "acp-tools-unavailable": CustomEvent<{ servers: string[]; agent: string }>;
  "acp-open": CustomEvent<void>;
  "acp-close": CustomEvent<void>;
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
  /** Sends a message (connects first when needed). */
  send(text: string): Promise<void>;
  /** Stops the running turn. */
  cancel(): Promise<void>;
  /** Clears the conversation and starts a fresh session. */
  newSession(): void;
  /** Connects ahead of the first message (so the model options show). */
  connect(): Promise<void>;
  open(): void;
  close(): void;
  toggle(): void;
  /** Used from the next session on. */
  setSystemPrompt(prompt: string | (() => string)): void;
  /** Adds a page tool (from the next session on, or at once before the first message); returns its removal. */
  addTool(tool: PageTool): () => void;
  updateSettings(patch: Partial<AcpChatSettings>): void;
  showSettings(show?: boolean): void;
  setFetch(fetch: FetchLike | undefined): void;
  focus(): void;
  destroy(): void;
}

class ConnectionReset extends Error {
  constructor() {
    super("Connection was reset");
  }
}

type Child = Node | string | null | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = String(value);
    else if (key === "text") el.textContent = String(value);
    else if (key.startsWith("on") && typeof value === "function") {
      el.addEventListener(key.slice(2), value as EventListener);
    } else if (key in el && typeof value !== "string") {
      (el as unknown as Record<string, unknown>)[key] = value;
    } else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children) if (child) el.append(child);
  return el;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function dataUrlImage(url: string): { data: string; mimeType: string } | null {
  const m = /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(url);
  return m ? { mimeType: m[1]!, data: m[2]! } : null;
}

const STATUS_ICON: Record<string, string> = { completed: "✓", failed: "✕" };

const STOP_NOTES: Record<string, string> = {
  cancelled: "Cancelled.",
  max_tokens: "Stopped: the output limit was reached.",
  max_turn_requests: "Stopped: the step limit was reached.",
  refusal: "The model declined to answer.",
};

interface ToolView {
  el: HTMLElement;
  diffs: HTMLElement;
  /** The `diffs` array the diff view shows. */
  diffSrc?: CollectedToolCall["diffs"] | null;
  status: HTMLElement;
  name: HTMLElement;
  body: HTMLElement;
  custom: HTMLElement;
  gallery: HTMLElement;
  imageCount: number;
  last: CollectedToolCall | null;
}

interface MessageView {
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
  imageCount?: number;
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
  const settings = loadSettings(storage, storageKey, { ...defaultSettings(providers, modes), ...options.defaultSettings });
  if (!modes.includes(settings.mode)) settings.mode = modes[0]!;
  if (!findPreset(providers, settings.provider)) {
    Object.assign(settings, { provider: providers[0]!.id, baseUrl: providers[0]!.baseUrl, model: providers[0]!.defaultModel });
  }
  const renderMarkdown = options.renderMarkdown ?? createMarkdownView;
  const highlighter = options.highlight ? createLazyHighlighter(options.highlight === true ? {} : options.highlight) : null;
  const highlightCode: HighlightCode | undefined =
    options.highlightCode ??
    (highlighter ? (code, language) => (highlighter.want(language) ? highlighter.html(code, language) : null) : undefined);
  const markdownOptions = { highlightCode, allowRemoteImages: options.allowRemoteImages };
  const diffOptions = {
    tokens: highlighter
      ? (code: string, language: string) => (highlighter.want(language) ? highlighter.tokens(code, language) : null)
      : undefined,
  };
  const pageTools = createPageToolServer(options.toolServerName ?? "page");
  for (const tool of options.tools ?? []) pageTools.tools.set(tool.name, tool);

  let systemPrompt = options.systemPrompt;
  let fetchImpl = options.fetch;
  let store: AcpSessionStore | null = null;
  let unsubscribe: (() => void) | null = null;
  let opening: Promise<AcpSessionStore> | null = null;
  let generation = 0;
  let snapshot: AcpSessionSnapshot | null = null;
  /** A message waiting for `prepare` / the first connect, shown until the store takes it. */
  let preparing: { text: string; images: string[] } | null = null;
  let localError: string | null = null;
  let notices: string[] = [];
  let toolsAvailable: boolean | null = null;
  let settingsOpen = !settingsReady(settings, providers) && settings.mode === "byok";
  let isOpen = !options.closable || Boolean(options.open);
  let destroyed = false;
  let renderedOptions: SessionConfigOption[] | null = null;
  let optionStatus = "";
  let optionSeq = 0;
  let optionPending = false;
  const views = new Map<string, MessageView>();
  const pendingPermissions = new Set<{ el: HTMLElement; resolve: (r: RequestPermissionResponse) => void }>();
  const seenTools = new Map<string, string>();
  const endedTurns = new Set<string>();
  const announced = new Set<string>();
  let lastError: string | null = null;

  // ----- DOM -------------------------------------------------------------------------------
  const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  root.replaceChildren();
  host.dataset.theme = options.theme ?? "auto";
  if (options.closable) host.setAttribute("closable", "");
  host.toggleAttribute("open", isOpen);

  const style = h("style", { text: CHAT_CSS + (options.styles ?? "") });
  const titleEl = h("span", { class: "title-text", text: title });
  const settingsBtn = h("button", { type: "button", class: "ghost", title: "Connection settings", text: "Setup" });
  const newBtn = h("button", { type: "button", class: "ghost", title: "Start a new conversation", text: "New" });
  const closeBtn = h("button", { type: "button", class: "ghost", title: "Close", "aria-label": "Close", text: "✕" });
  closeBtn.hidden = !options.closable;
  const header = h(
    "header",
    { class: "header", part: "header" },
    h("div", { class: "title" }, titleEl, options.badge === null ? null : h("span", { class: "badge", text: options.badge ?? "acp-web" })),
    h("slot", { name: "header" }),
    h("div", { class: "header-actions" }, settingsBtn, newBtn, closeBtn),
  );

  const connDot = h("span", { class: "dot" });
  const connLabel = h("span", { class: "conn-label" });
  const configureBtn = h("button", { type: "button", class: "link small", text: "Configure" });
  const connBar = h("div", { class: "conn", part: "connection" }, connDot, connLabel, configureBtn);
  const optionsBar = h("div", { class: "options", part: "options" });

  // Settings
  const field = (label: string | Node, control: HTMLElement) => h("label", { class: "field" }, h("span", {}, label), control);
  const modeSelect = h(
    "select",
    {},
    ...modes.map((m) =>
      h("option", {
        value: m,
        text: { byok: "API key in the browser (BYOK)", bridge: "Local agent (acp-web bridge)", http: "Remote ACP server (HTTP)" }[m],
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
    h("div", { class: "hint" }, "Run a local ACP agent and connect it to this page:", bridgeCmd, h("div", { class: "row" }, copyBtn, probeBtn), bridgeStatus),
  );
  const httpGroup = h("div", { class: "settings-group" }, field("ACP endpoint", httpUrlInput), field("X-API-Key", httpKeyInput));
  const saveBtn = h("button", { type: "submit", class: "primary", text: "Save & connect" });
  const settingsForm = h(
    "form",
    { class: "settings", part: "settings" },
    modeField,
    byokGroup,
    bridgeGroup,
    httpGroup,
    h("div", { class: "settings-footer" }, saveBtn),
  );
  for (const group of [byokGroup, bridgeGroup, httpGroup]) group.style.cssText = "display:flex;flex-direction:column;gap:10px";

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
      h("button", { type: "button", class: "chip", text: s.label, title: s.prompt, onclick: () => void chat.send(s.prompt) }),
    ),
  );
  const emptyEl = h("div", { class: "empty", part: "empty" }, h("slot", { name: "empty" }, emptyTitle, emptyDesc), chips);
  const listEl = h("div", { class: "msg-list", style: "display:contents" });
  const pendingEl = h("div", { style: "display:contents" });
  const activityLabel = h("span");
  const activityEl = h("div", { class: "activity", role: "status" }, h("span", { class: "dots" }, h("i"), h("i"), h("i")), activityLabel);
  const permissionsEl = h("div", { style: "display:contents" });
  const noticesEl = h("div", { style: "display:contents" });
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
    errorEl,
  );

  // Composer
  const input = h("textarea", {
    rows: 2,
    placeholder: options.placeholder ?? "Message the agent… (Enter to send, Shift+Enter for a new line)",
    "aria-label": "Message",
  });
  const attachBoxes = (options.attachments ?? []).map((a) => {
    const box = h("input", { type: "checkbox" });
    return { attachment: a, box, el: h("label", { class: "attach", title: a.title }, box, h("span", { text: a.label })) };
  });
  const usageEl = h("span", { class: "usage" });
  const stopBtn = h("button", { type: "button", text: "Stop" });
  const sendBtn = h("button", { type: "submit", class: "primary", text: "Send" });
  const composer = h(
    "form",
    { class: "composer", part: "composer" },
    input,
    h(
      "div",
      { class: "composer-row" },
      h("div", { class: "composer-extras" }, ...attachBoxes.map((a) => a.el), h("slot", { name: "composer" }), usageEl),
      h("div", { class: "composer-actions" }, stopBtn, sendBtn),
    ),
  );
  const lightboxImg = h("img", { alt: "" });
  const lightbox = h("div", { class: "lightbox", role: "dialog", "aria-label": "Image" }, lightboxImg);
  lightbox.hidden = true;

  root.append(
    style,
    header,
    connBar,
    optionsBar,
    settingsForm,
    messagesEl,
    composer,
    h("slot", { name: "footer" }),
    lightbox,
  );

  // ----- helpers ---------------------------------------------------------------------------
  const emit = (name: keyof AcpChatEventMap, detail?: unknown) => {
    host.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  };

  const openLightbox = (src: string) => {
    lightboxImg.src = src;
    lightbox.hidden = false;
  };
  const closeLightbox = () => {
    lightbox.hidden = true;
    lightboxImg.removeAttribute("src");
  };

  const imageEl = (src: string, alt: string) =>
    h("img", { src, alt, title: "Click to enlarge", onclick: () => openLightbox(src) });

  const nearBottom = () => messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 48;
  const scrollToEnd = () => {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  };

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
    const origin = typeof location === "object" && location.origin && location.origin !== "null" ? location.origin : "https://your.site";
    bridgeCmd.textContent = (options.bridgeCommand ?? defaultBridgeCommand)(origin);
    settingsForm.hidden = !settingsOpen;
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
    const connected = Boolean(snapshot?.sessionId);
    let label: string;
    let ok = ready();
    if (settings.mode === "byok") {
      const p = preset();
      label = ok ? `${p?.label ?? "BYOK"} · ${settings.model || "no model"}` : `${p?.label ?? "BYOK"} · add an API key to start`;
    } else if (settings.mode === "bridge") {
      label = `Local agent · ${snapshot?.agentInfo?.title ?? snapshot?.agentInfo?.name ?? settings.bridgeUrl}`;
    } else {
      ok = Boolean(settings.httpUrl);
      label = ok ? `Remote · ${settings.httpUrl}` : "Remote · set the endpoint URL";
    }
    connDot.className = `dot ${connected ? "ok" : ok ? "" : "warn"}`;
    connDot.title = connected ? "Connected" : ok ? "Not connected yet" : "Setup needed";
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
    if (!force && opts === renderedOptions) return;
    renderedOptions = opts;
    optionsBar.replaceChildren();
    for (const opt of opts) {
      const wrap = h("label", { class: "option", title: opt.description ?? undefined });
      const name = h("span", { text: opt.name || opt.configId });
      if (opt.type === "boolean") {
        const box = h("input", { type: "checkbox", checked: Boolean(opt.currentValue), disabled: optionPending });
        box.addEventListener("change", () => void changeOption(opt.configId, box.checked));
        wrap.append(box, name);
      } else if (opt.type === "select") {
        const entries = opt.options ?? [];
        const count = entries.reduce((n, e) => n + ("options" in e && Array.isArray(e.options) ? e.options.length : 1), 0);
        if (count <= 1) continue; // nothing to pick
        const sel = h("select", { disabled: optionPending });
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
    }
    if (optionStatus) optionsBar.append(h("span", { class: "option-status", text: optionStatus }));
    optionsBar.hidden = !optionsBar.hasChildNodes();
    // BYOK: the picked model is also the one the next session starts with.
    const model = opts.find((o) => o.configId === "model" && o.type === "select");
    if (settings.mode === "byok" && model && typeof model.currentValue === "string" && model.currentValue !== settings.model) {
      settings.model = model.currentValue;
      saveSettings(storage, storageKey, settings);
      renderConnection();
    }
  }

  async function changeOption(configId: string, value: string | boolean): Promise<void> {
    const s = store;
    if (!s) return;
    const seq = ++optionSeq;
    optionPending = true;
    optionStatus = "";
    for (const el of Array.from(optionsBar.querySelectorAll("select, input"))) (el as HTMLInputElement).disabled = true;
    try {
      await s.setConfigOption(configId, value);
    } catch (err) {
      if (s === store && seq === optionSeq) optionStatus = `Could not change ${configId}: ${errorText(err)}`;
    }
    if (s !== store || seq !== optionSeq) return;
    optionPending = false;
    renderOptions(true);
  }

  // ----- connection ------------------------------------------------------------------------
  async function resolveServers(): Promise<Record<string, McpHandlerLike>> {
    const extra = typeof options.mcpServers === "function" ? await options.mcpServers() : (options.mcpServers ?? {});
    return pageTools.tools.size > 0 ? { [options.toolServerName ?? "page"]: pageTools, ...extra } : { ...extra };
  }

  function makeTransport(s: AcpChatSettings, servers: Record<string, McpHandlerLike>): { transport: AcpTransport; inProcess: boolean } {
    const custom = options.createTransport?.({ ...s });
    if (custom) return { transport: custom, inProcess: false };
    if (s.mode === "bridge") return { transport: createWebSocketTransport(s.bridgeUrl.trim() || defaultSettings().bridgeUrl), inProcess: false };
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
    const baseUrl = p?.custom ? s.baseUrl.trim() : p?.baseUrl || s.baseUrl.trim();
    return {
      transport: createByokTransport({
        provider: p?.api ?? "openai",
        apiKey: s.apiKey.trim() || "no-key",
        model: s.model.trim() || p?.defaultModel || "",
        baseUrl,
        ...(p?.headers ? { headers: p.headers({ appName: options.appName ?? title }) } : {}),
        mcpHandlers: Object.values(servers),
        availableModels: p?.models ?? [],
        discoverModels: true,
        ...options.byokOptions,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      }),
      inProcess: true,
    };
  }

  function ensureStore(): Promise<AcpSessionStore> {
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
      if (gen !== generation) throw new ConnectionReset();
      const servers = await resolveServers();
      const cwd = s.mode === "bridge" ? await bridgeSessionCwd(s.bridgeUrl.trim() || defaultSettings().bridgeUrl, fetchImpl) : "/";
      if (gen !== generation) throw new ConnectionReset();
      const prompt = resolveSystemPrompt();
      let inProcess = false;
      const meta = options.sessionMeta?.(s.mode);
      const next = new AcpSessionStore({
        createTransport: () => {
          const made = makeTransport(s, servers);
          inProcess = made.inProcess;
          return made.transport;
        },
        clientOptions: {
          clientInfo: options.clientInfo ?? { name: "acp-web-chat", title, version: VERSION },
          mcpServers: servers,
          onPermissionRequest: options.onPermissionRequest ?? askPermission,
        },
        sessionParams: { cwd, ...(prompt ? { systemPrompt: prompt } : {}), ...(meta ? { _meta: meta } : {}) },
      });
      store = next;
      unsubscribe = next.subscribe(() => {
        if (store !== next) return;
        const before = snapshot;
        snapshot = next.getSnapshot();
        if (!before?.sessionId && snapshot.sessionId) onConnected(Object.keys(servers), Boolean(prompt), inProcess);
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

  function disposeStore(): void {
    generation += 1;
    opening = null;
    unsubscribe?.();
    unsubscribe = null;
    store?.dispose();
    store = null;
    snapshot = null;
    preparing = null;
    localError = null;
    notices = [];
    toolsAvailable = null;
    optionStatus = "";
    optionSeq += 1;
    optionPending = false;
    for (const p of pendingPermissions) p.resolve({ outcome: { outcome: "cancelled" } });
    pendingPermissions.clear();
    permissionsEl.replaceChildren();
    for (const view of views.values()) view.md?.dispose();
    views.clear();
    listEl.replaceChildren();
    seenTools.clear();
    endedTurns.clear();
    announced.clear();
    lastError = null;
    renderOptions(true);
    render();
  }

  /** Connects in the background; failures show as the chat's error. */
  function warmUp(): void {
    if (store || opening || !ready()) return;
    ensureStore()
      .then((s) => s.connect())
      .catch((err) => {
        if (err instanceof ConnectionReset) return;
        if (!store) localError = errorText(err);
        render();
      });
  }

  // ----- permissions -----------------------------------------------------------------------
  function askPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    return new Promise((resolve) => {
      const subject = params.subject;
      let detail = "";
      if (subject?.type === "command") detail = `$ ${subject.command}\n(in ${subject.cwd})`;
      else if (subject?.type === "tool_call" && subject.toolCall?.rawInput !== undefined) {
        detail = JSON.stringify(subject.toolCall.rawInput, null, 2).slice(0, 2000);
      }
      const what = params.title || (subject?.type === "tool_call" ? subject.toolCall?.title : "") || "an action";
      const entry = { el: h("div"), resolve: (r: RequestPermissionResponse) => resolve(r) };
      const finish = (r: RequestPermissionResponse) => {
        if (!pendingPermissions.delete(entry)) return;
        entry.el.remove();
        resolve(r);
        render();
      };
      const buttons = params.options.map((o) =>
        h("button", {
          type: "button",
          class: o.kind.startsWith("allow") ? "allow" : o.kind.startsWith("reject") ? "reject" : "",
          text: o.name,
          onclick: () => finish({ outcome: { outcome: "selected", optionId: o.optionId } }),
        }),
      );
      if (buttons.length === 0) {
        buttons.push(h("button", { type: "button", text: "Dismiss", onclick: () => finish({ outcome: { outcome: "cancelled" } }) }));
      }
      entry.el = h(
        "div",
        { class: "permission", part: "permission", role: "alertdialog", "aria-label": "Permission request" },
        h("div", { class: "permission-title", text: `The agent wants to: ${what}` }),
        params.description ? h("div", { class: "muted", text: params.description }) : null,
        detail ? h("pre", { text: detail }) : null,
        h("div", { class: "row" }, ...buttons),
      );
      pendingPermissions.add(entry);
      permissionsEl.append(entry.el);
      render();
      scrollToEnd();
    });
  }

  // ----- messages --------------------------------------------------------------------------
  function userView(m: { text: string; images: { data: string; mimeType: string }[] }, pending: string | null): HTMLElement {
    return h(
      "div",
      { class: `msg msg-user${pending !== null ? " msg-pending" : ""}`, part: "message user-message" },
      pending ? h("div", { class: "msg-tag", text: pending }) : null,
      m.text ? h("div", { class: "text", text: m.text }) : null,
      m.images.length
        ? h("div", { class: "thumbs" }, ...m.images.map((img) => imageEl(`data:${img.mimeType};base64,${img.data}`, "Attached image")))
        : null,
    );
  }

  function assistantView(): MessageView {
    const thoughtPre = h("pre");
    const thought = h("details", { class: "thought" }, h("summary", { text: "Reasoning" }), thoughtPre);
    const tools = h("div", { class: "tools" });
    const textEl = h("div", { class: "md", part: "markdown" });
    const images = h("div", { class: "gallery" });
    const note = h("div", { class: "note" });
    const meta = h("div", { class: "meta" });
    const el = h("div", { class: "msg msg-assistant", part: "message assistant-message" }, thought, tools, textEl, images, note, meta);
    return {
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
      imageCount: 0,
      note,
      meta,
    };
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

  function updateTool(view: MessageView, tc: CollectedToolCall): void {
    let tv = view.toolViews!.get(tc.toolCallId);
    if (!tv) {
      const status = h("span", { class: "status" });
      const name = h("span", { class: "tool-name" });
      const body = h("div", { class: "tool-body" });
      const details = h("details", { class: "tool-details" }, h("summary", {}, status, name), body);
      const custom = h("div", { class: "tool-custom" });
      const diffs = h("div", { class: "tool-diffs" });
      const gallery = h("div", { class: "gallery" });
      const el = h("div", { class: "tool", part: "tool-call" }, details, diffs, custom, gallery);
      tv = { el, diffs, diffSrc: undefined, status, name, body, custom, gallery, imageCount: 0, last: null };
      view.toolViews!.set(tc.toolCallId, tv);
      view.tools!.append(el);
    }
    if (tv.last === tc) return;
    tv.last = tc;
    tv.el.dataset.tool = tc.name ?? tc.title;
    tv.status.className = `status ${tc.status}`;
    tv.status.textContent = STATUS_ICON[tc.status] ?? "";
    tv.status.title = tc.status;
    tv.name.textContent = tc.title || tc.name || tc.toolCallId;
    const parts: HTMLElement[] = [];
    if (tc.rawInput !== undefined && tc.rawInput !== null) {
      parts.push(h("div", { class: "small muted", text: "Input" }), h("pre", { text: JSON.stringify(tc.rawInput, null, 2).slice(0, 4000) }));
    }
    const output = tc.content
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (output) parts.push(h("div", { class: "small muted", text: "Output" }), h("pre", { text: output.slice(0, 4000) }));
    tv.body.replaceChildren(...parts);
    const imgs = tc.content.filter((b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image");
    for (const img of imgs.slice(tv.imageCount)) {
      tv.gallery.append(imageEl(`data:${img.mimeType};base64,${img.data}`, `${tc.title || "Tool"} image`));
    }
    tv.imageCount = imgs.length;
    renderDiffs(tv, tc);
    const renderer = options.toolRenderers?.[tc.name ?? ""] ?? options.toolRenderers?.[tc.title] ?? options.toolRenderers?.["*"];
    if (renderer) {
      try {
        renderer({ toolCall: tc, element: tv.custom, chat });
      } catch (err) {
        tv.custom.textContent = `Tool renderer failed: ${errorText(err)}`;
      }
    }
    const before = seenTools.get(tc.toolCallId);
    if (before === undefined) emit("acp-tool-call", { toolCall: tc });
    if (before !== tc.status && (tc.status === "completed" || tc.status === "failed")) emit("acp-tool-result", { toolCall: tc });
    seenTools.set(tc.toolCallId, tc.status);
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
    for (const img of own.slice(view.imageCount)) view.images!.append(imageEl(`data:${img.mimeType};base64,${img.data}`, "Image"));
    view.imageCount = Math.max(view.imageCount ?? 0, own.length);
    const ended = m.stopReason !== undefined && !streaming;
    view.note!.textContent = ended
      ? (STOP_NOTES[m.stopReason!] ?? (!m.text && m.toolCalls.length === 0 ? "Done." : ""))
      : "";
    view.note!.hidden = !view.note!.textContent;
    view.meta!.textContent = m.usage ? formatTurnUsage(m.usage) : "";
    view.meta!.hidden = !m.usage;
    if (ended && !endedTurns.has(m.id)) {
      endedTurns.add(m.id);
      emit("acp-message", { message: m });
      emit("acp-turn-end", { message: m, stopReason: m.stopReason });
    }
  }

  function render(): void {
    if (destroyed) return;
    const stick = nearBottom();
    const snap = snapshot;
    const messages = snap?.messages ?? [];
    const working = Boolean(preparing) || snap?.status === "streaming" || snap?.status === "connecting";

    // Messages, in order.
    const live = new Set<string>();
    messages.forEach((m, i) => {
      live.add(m.id);
      let view = views.get(m.id);
      if (!view) {
        view = m.role === "user" ? { el: userView(m, null), message: m, streaming: false } : assistantView();
        views.set(m.id, view);
        if (m.role === "user" && !announced.has(m.id)) {
          announced.add(m.id);
          emit("acp-message", { message: m });
        }
      }
      if (m.role === "assistant") {
        const streaming = snap?.status === "streaming" && i === messages.length - 1 && m.stopReason === undefined;
        updateAssistant(view, m, streaming);
      }
      if (listEl.children[i] !== view.el) listEl.insertBefore(view.el, listEl.children[i] ?? null);
    });
    for (const [id, view] of views) {
      if (!live.has(id)) {
        view.md?.dispose();
        view.el.remove();
        views.delete(id);
      }
    }

    // Messages the agent has not taken yet.
    pendingEl.replaceChildren(
      ...(preparing
        ? [userView({ text: preparing.text, images: preparing.images.map((u) => dataUrlImage(u)!).filter(Boolean) }, "")]
        : []),
      ...(snap?.pending ?? []).map((p) =>
        userView(p, p.delivery === "queue" ? "Queued" : p.delivery === "steer" ? "Steering in" : ""),
      ),
    );

    emptyEl.hidden = messages.length > 0 || Boolean(preparing) || (snap?.pending.length ?? 0) > 0;

    // What the agent is doing.
    const last = messages[messages.length - 1];
    const running = last?.role === "assistant" ? last.toolCalls.find((t) => t.status === "pending" || t.status === "in_progress") : undefined;
    const writing = last?.role === "assistant" && last.stopReason === undefined && Boolean(last.text) && !running;
    activityEl.hidden = !working || writing || pendingPermissions.size > 0;
    activityLabel.textContent =
      preparing || snap?.status === "connecting" ? "Connecting…" : running ? `Running ${running.title}…` : "Thinking…";

    noticesEl.replaceChildren(...notices.map((n) => h("div", { class: "notice", part: "notice", role: "status", text: n })));

    const error = localError ?? snap?.error ?? null;
    errorEl.textContent = error ? `Error: ${error}` : "";
    errorEl.hidden = !error;
    if (error && error !== lastError) emit("acp-error", { message: error });
    lastError = error;

    // Composer.
    const busy = working && (snap?.promptDelivery.length ?? 0) === 0;
    sendBtn.disabled = busy;
    sendBtn.textContent = working && !busy ? "Steer" : "Send";
    sendBtn.title = working && !busy ? "Send while the agent works: it reads the message at its next step" : "";
    stopBtn.hidden = snap?.status !== "streaming";
    const u = usageLine(snap?.usage ?? null, snap?.context ?? null, snap?.quota?.pools ?? []);
    usageEl.textContent = u.text;
    usageEl.title = u.title;

    renderOptions();
    renderConnection();
    if (stick) scrollToEnd();
  }

  // ----- sending ---------------------------------------------------------------------------
  async function send(text: string): Promise<void> {
    const raw = text.trim();
    if (!raw || destroyed) return;
    if (settingsOpen && ready()) {
      settingsOpen = false;
      syncSettingsForm();
    }
    const images: string[] = [];
    for (const { attachment, box } of attachBoxes) {
      if (!box.checked) continue;
      box.checked = false;
      try {
        const url = await attachment.capture();
        if (url && dataUrlImage(url)) images.push(url);
      } catch {
        // a failed capture just isn't attached
      }
    }
    let context: string | null | undefined = null;
    try {
      context = await options.getContext?.();
    } catch {
      context = null;
    }
    const blocks: ContentBlock[] = [{ type: "text", text: raw }];
    if (context) blocks.push({ type: "text", text: context });
    for (const url of images) blocks.push({ type: "image", ...dataUrlImage(url)! });

    localError = null;
    const shown = { text: context ? `${raw}\n${context}` : raw, images };
    if (!store) preparing = shown;
    render();
    scrollToEnd();
    const gen = generation;
    let s: AcpSessionStore;
    try {
      s = await ensureStore();
    } catch (err) {
      if (gen === generation && !(err instanceof ConnectionReset)) {
        preparing = null;
        localError = errorText(err);
        render();
      }
      return;
    }
    if (preparing === shown) preparing = null;
    const sending = s.send(blocks);
    render();
    scrollToEnd();
    await sending;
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
    disposeStore();
    if (had || ready()) warmUp();
    input.focus();
  });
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
  composer.addEventListener("submit", (e) => {
    e.preventDefault();
    if (sendBtn.disabled) return;
    const text = input.value;
    input.value = "";
    autosize();
    void send(text);
  });
  const autosize = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight + 2, 200)}px`;
  };
  input.addEventListener("input", autosize);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      composer.requestSubmit();
    }
  });
  lightbox.addEventListener("click", closeLightbox);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !lightbox.hidden) closeLightbox();
  };
  root.addEventListener("keydown", onKey as EventListener);
  if (typeof document === "object") document.addEventListener("keydown", onKey);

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
    send,
    async cancel() {
      await store?.cancel();
    },
    newSession() {
      disposeStore();
    },
    async connect() {
      const s = await ensureStore();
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
      if (store && (snapshot?.messages.length ?? 0) === 0 && !preparing) disposeStore();
      return () => {
        if (pageTools.tools.get(tool.name) === tool) pageTools.tools.delete(tool.name);
      };
    },
    updateSettings(patch) {
      Object.assign(settings, patch);
      saveSettings(storage, storageKey, settings);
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
    focus() {
      input.focus();
    },
    destroy() {
      if (destroyed) return;
      disposeStore();
      destroyed = true;
      offHighlight?.();
      if (typeof document === "object") document.removeEventListener("keydown", onKey);
      root.replaceChildren();
    },
  };

  const offHighlight = highlighter?.onLoad(() => {
    for (const view of views.values()) {
      view.md?.refresh?.();
      for (const tv of view.toolViews?.values() ?? []) {
        if (tv.last?.diffs?.length) {
          tv.diffSrc = null;
          renderDiffs(tv, tv.last);
        }
      }
    }
  });

  syncSettingsForm();
  render();
  if (isOpen && settings.mode === "byok") warmUp();
  return chat;
}
