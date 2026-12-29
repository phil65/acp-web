/**
 * `acp-web/ui` — a small chat with an ACP agent for any web page, built on `AcpSessionStore`:
 * connection settings (BYOK, the local bridge, remote ACP), streamed Markdown (`@pierre/words`),
 * tool calls, permission prompts, the agent's options and usage. Page functions become MCP tools,
 * page prompt templates MCP prompts (the `/` menu) and page resources MCP resources (`@`).
 *
 * This is the only entry point that imports `@pierre/words`; it loads on first use. Ghost-text
 * autocomplete (`ghost` option) is `acp-web/ui/ghost`, loaded only when that option is set.
 */

export {
  mountAcpChat,
  type AcpChat,
  type AcpChatEventMap,
  type AcpChatOptions,
  type ChatAttachment,
  type ChatContextResource,
  type ToolRenderer,
} from "./chat.js";
export { renderDiffView, type DiffRenderer, type DiffViewOptions, type V1Diff } from "./diff.js";
// Types only: the ghost-text module itself loads on demand (`ghost` option, or `acp-web/ui/ghost`).
export type { GhostContext, GhostMessage, GhostOptions, GhostSource } from "./ghost.js";
export {
  DEFAULT_HIGHLIGHT_LANGS,
  createLazyHighlighter,
  type CodeToken,
  type HighlightOptions,
  type LazyHighlighter,
} from "./highlight.js";
export { defineAcpChatElement, type AcpChatElement } from "./element.js";
export {
  createPageToolServer,
  fillPromptTemplate,
  readPageResource,
  renderPagePrompt,
  type PagePrompt,
  type PagePromptArgument,
  type PageResource,
  type PageTool,
  type PageToolResult,
  type PageToolUi,
} from "./page-tools.js";
export type { McpAppCsp, McpToolAnnotations } from "./mcp-apps.js";
export {
  canUseWasm,
  createMarkdownView,
  createPlainTextView,
  safeMarkdownUrl,
  type HighlightCode,
  type MarkdownRendererFactory,
  type MarkdownView,
  type MarkdownViewOptions,
} from "./markdown.js";
export {
  DEFAULT_PROVIDERS,
  bridgeHealthUrl,
  defaultSettings,
  loadSettings,
  probeBridge,
  saveSettings,
  type AcpChatMode,
  type AcpChatSettings,
  type BridgeHealth,
  type ProviderPreset,
  type SettingsStorage,
} from "./settings.js";
export { CHAT_CSS } from "./styles.js";
