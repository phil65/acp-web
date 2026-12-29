# Roadmap: ideas not built yet

## AI SDK adapter and in-browser models (`acp-web/ai-sdk`)

Status: idea, not started (2026-12-09). Owner: document as a possible future option.

**What:** a subpath `acp-web/ai-sdk` with `createAiSdkTransport({ model, ... })`, turning any
Vercel AI SDK `LanguageModel` into an ACP agent (like `createByokTransport`, but the model calls
go through the AI SDK's `streamText` with tools). `ai` would be an optional peer dependency;
the root entrypoint stays dependency-free.

**Why:** every AI SDK provider without maintaining adapters ourselves, and in particular models
running in the browser, through existing AI SDK providers (checked on npm 2026-12-09):

| Package | Runs |
| --- | --- |
| `@browser-ai/core` | the browser's built-in model (Chrome / Edge Prompt API, Gemini Nano), no download |
| `@browser-ai/web-llm` | WebLLM (WebGPU) |
| `@browser-ai/transformers-js` | transformers.js (the engine ghost-prompt uses) |

(formerly `@built-in-ai/*`.)

**Open question before building:** how well these providers do tool calling. An agent like the
formcad playground's needs several tool calls in a row; ghost-prompt's 350-700M models are fine
for ghost text but not for that. Something around Qwen3-4B (~2.5 GB download) is a realistic
minimum, so in-browser models are a "try without an account" mode, not a replacement.

**Model choice:** the AI SDK has no general way to list models (only its own gateway:
`gateway.getAvailableModels()`), so the adapter takes its Model option from `availableModels` or a
`discoverModels` source, as the BYOK agent does; for in-browser models a small catalog.

**Alternative without the AI SDK:** an in-browser engine behind a `fetch` that answers
`POST /chat/completions` (streaming, tool calls) and `GET /models` (the catalog), passed to
`createByokTransport({ fetch })`. Nothing else changes, but we would maintain the engine glue.

**Shared with ghost-prompt (later):** worker lifecycle, download progress, Cache Storage handling.
The model use differs (chat with tools here, completion with logits tricks there).

## Page tools for agents without MCP over ACP

Status: idea, not started (2026-12-28). Owner: only write it down for now; nobody has asked for it.

**What:** page tools, prompts and resources are one in-browser MCP server, and they reach an agent
over ACP (`mcp/message`). An agent that doesn't advertise MCP over ACP (`capabilities.session.mcp.acp`,
v1 `mcpCapabilities.acp`) can't receive them: the chat says so in a notice, `chat.toolsAvailable` is
`false` and the element dispatches `acp-tools-unavailable`. The bridge could close that gap for
local agents: `acp-web bridge` would offer the page's MCP server to the agent as an ordinary stdio
(or local HTTP) MCP server in `session/new`'s `mcpServers`, the way `--mcp "npx formcad mcp"`
injects one today, and tunnel its messages over the WebSocket to the page.

**Why:** every local agent would get the page's tools, whatever it implements of the MCP-over-ACP
RFD. Today that is the only way in for bridge agents.

**Open questions before building:**
- Which agents this is for. Claude Code, Codex and Gemini are to be checked first: if all three
  advertise MCP over ACP by then, the tunnel has no user.
- The tunnel is a small MCP proxy process (or a port) per session that the bridge starts and the
  agent connects to; it has to end with the session and must not be reachable by anything else on
  the machine (a token, as the WebSocket has).
- Only the bridge can do it. A remote agent behind a URL stays without page tools.

## MCP Apps: a tool's page in the chat

Status: step 1 is built (2026-12-29; README, "A page for a tool"). Step 2 waits for the adapters.

**What:** a tool may name a page (`_meta.ui.resourceUri`, a `ui://` resource with the MIME type
`text/html;profile=mcp-app`) that the host shows with its result in a sandboxed iframe, e.g. a chart, a
form or a 3D viewer ([MCP Apps](https://github.com/modelcontextprotocol/ext-apps), SEP-1865). The page
can call tools of its server through the host.

**Which servers** (checked 2026-12-29):

| The MCP server runs | Possible | Why |
| --- | --- | --- |
| in the page (page tools, MCP over ACP) | yes, with any agent that takes them | acp-web is the server's side of `mcp/message`: it has the tool's metadata, the page and the full result. The Claude and Codex adapters send `sessionId` and `toolCallId` with `tools/call`, which ties a result to its tool call. |
| at the agent (stdio, HTTP) | not yet | The agent holds the connection and ACP has no standard for it. Open pull requests share one contract: `_meta.mcpApps` in the capabilities, `_meta.mcpApp` (`server`, `tool`, `resourceUri`, `toolResult`) on the tool call, `_session/mcp/resources/read` and `_session/mcp/tools/call` (`checkPermissions`): claude-agent-acp [#1718](https://github.com/agentclientprotocol/claude-agent-acp/pull/1718) and [#1938](https://github.com/agentclientprotocol/claude-agent-acp/pull/1938) (a smaller one with the same contract), codex-acp [#813](https://github.com/agentclientprotocol/codex-acp/pull/813). |

**Step 2:** servers at the agent, once one of the pull requests is merged: the same view, with the page and its
tool calls going through the agent. `AppCall.server` is the place for it.

**Answered:**
- *The sandbox without a domain of its own.* A hostile page was tried in Chrome 159 and Firefox 161, some 50 ways out. In
  one `srcdoc` frame with the CSP in a `<meta>`, the page can navigate its own frame to any address and take data along.
  In two nested ones it can't: the outer has only our code, and its `frame-src` governs where the inner one goes. What is
  left is WebRTC (Chrome) and a bare preconnect (Firefox). An origin in `frameDomains` is open to the page's own
  frame as well: the page's CSP is the outer one's, so it can't allow the one without the other.
- *The site's own CSP* is inherited. If it forbids inline scripts, the frame's script does not report and the card
  stays a normal one. A page served by the site could be used instead of `srcdoc` (an option for its address);
  nobody needs it yet.
- *`AppBridge` or our own:* our own, about 7 KB minified in a chunk that loads with the first page. The tests run the official
  `App` class against it.

**Where we differ from the spec** (2026-01-26):
- The spec wants the sandbox on another origin with `allow-same-origin`. Ours has an opaque origin, so pages have no
  storage, and `'self'` is in no directive.
- `data:` and `blob:` sources and WebAssembly are allowed in addition to the default CSP: they are the page's own content.
- `ui/resource-teardown` is sent, but the chat doesn't wait for the answer.
- Theme colors are the current ones, sent again when they change, not `light-dark()` pairs.

**Left out, all optional:** other display modes, `resources/read` and logging for pages, `ui/update-model-context`,
partial tool input, permissions (camera, microphone, …), `domain`, `prefersBorder`, the deprecated
`_meta["ui/resourceUri"]`.

**Open:** the first user. None was found among our own MCP servers; a 3D viewer in formcad is the likely one.
