# acp-web

**Zero-dependency browser & web [Agent Client Protocol (ACP v2)](https://agentclientprotocol.com) client, transparent ACP v1 compatibility layer, in-browser BYOK-as-ACP agent shim, and local stdio-to-WebSocket ACP bridge.**

Build your web app UI once against **ACP v2** — then let users seamlessly choose between:

1. **BYOK in the browser** (`createByokTransport`) — works on static HTML / GitHub Pages with OpenRouter, OpenAI, Anthropic, Gemini, or any OpenAI-compatible CORS API, speaking ACP v2 natively with multi-session history, SSE streaming, reasoning chunks, cancellation, and multi-step tool calling (including wiring any in-browser MCP handler like [`formcad`](https://github.com/phil65/formcad)'s `createMcpHandler()`).
2. **Remote ACP HTTP servers** (`createHttpSseTransport`) — connects directly to ACP's Streamable HTTP endpoints (like Contexter `/api/acp`, or any server built on the official SDK's `AcpServer`), with any number of sessions per connection; servers that answer in each POST's response work too.
3. **Local stdio ACP agents** (`createWebSocketTransport` + `npx acp-web bridge`, or `createStdioTransport` from Node.js / Bun) — connects even a static HTTPS site to local agents (`claude-agent-acp`, `codex`, `gemini`, etc.) over loopback WebSocket with Origin validation, and exposes in-browser tools to them via **MCP over ACP** (`mcp/message`).

```text
                       ┌─────────────────────────────────────────────┐
                       │         Your Web App / Static Site          │
                       │      new AcpClient() (ACP v2 + v1 compat)   │
                       └───────┬──────────────┬──────────────┬───────┘
                               │              │              │
         ┌─────────────────────┘              │              └──────────────────────┐
         ▼                                    ▼                                     ▼
  createByokTransport()            createHttpSseTransport()            createWebSocketTransport()
  (in-browser ByokAcpAgent, v2)    (POST + GET event streams)          (ws://127.0.0.1:4174)
         │                                    │                                     │
         ▼                                    ▼                                     ▼
  OpenRouter / Anthropic /         Remote ACP Server                   npx acp-web bridge
  Gemini / OpenAI / Ollama         (v2 or v1 via compat)               (zero-dep RFC 6455 WS)
         │                                                                          │
         ▼                                                                          ▼
  Browser tools & MCP handlers                                         Local stdio ACP agent
  (toolsFromMcpHandler)                                                (v2 or v1, + MCP over ACP)
```

## Features

- **Zero runtime dependencies in the core** — pure TypeScript/ESM (only the optional `acp-web/ui` entry imports `@pierre/words`); root entrypoint (`acp-web`) and `acp-web/byok` have zero `node:*` imports and require no `@types/node`.
- **ACP v2-first `AcpClient`** — speaks `PROTOCOL_VERSION = 2` (`initialize` with `info`/`capabilities`, `session/new`, `session/resume`, `session/prompt`, `session/cancel`, `session/list`, `session/close`, `session/options`, `session/set_config_option`), tracks `client.agentCapabilities`, streams v2 `session/update` notifications (`agent_message_chunk`, `agent_thought_chunk`, `tool_call_update`, `tool_call_content_chunk`, `state_update`, `plan_update`, `usage_update` (a patch: `applyUsageUpdate`), `token_usage`, `session_info_update`, `config_option_update`), and resolves `prompt()` on the turn's `idle` `state_update` (rejecting with `AcpError` on `stopReason: "error"`). The turn's `usage` is its `token_usage` updates added up, or the idle state's `usage` from an agent that does not send those. `onNotification(method, params)` sees every agent notification (e.g. `auth/status_update` or `_`-extensions).
- **Quota status (unstable ACP RFD)** — `client.quotaStatus()` (`quota/status`, gated on the agent's `capabilities.quota`), `client.quota` (the snapshot held: the last result or `quota/status_update`, in arrival order) and `onQuotaStatus(listener)`; `AcpSessionStore` fetches it after `initialize` and keeps it current as `quota`. The BYOK agent reports OpenRouter's credits, key limit, budgets and free-model requests, and turns OpenRouter's spent-limit errors into `QUOTA_EXCEEDED` (-32003).
- **Transparent ACP v1 compatibility layer** — applied automatically inside `AcpClient` for every transport (`wrapV1CompatTransport`). Real v2 agents pass straight through untouched; v1 agents (`protocolVersion: 1`, or v1-shaped servers echoing `2` with `agentInfo`/`agentCapabilities` and no `info`) are translated in place (config options, models/modes, prompt lifecycle, `tool_call` → `tool_call_update`, v1 diffs, `plan` → `plan_update`, `session/request_permission` `toolCall` → `title` + `subject`, capability flags including `quota` and `auth.status`). Since the agent's version is unknown until it answers, `initialize` also carries v1's `clientCapabilities` and `clientInfo`, mapped from v2's `capabilities` and `info` (`toV1ClientCapabilities`: elicitation, prompt suggestions, `auth.terminal`, and `session.tokenUsage`, without which a v1 agent sends no `token_usage`; `fs` and `terminal` are `false`), so a v1 agent such as Antigravity asks its questions through `elicitation/create`; a v2 agent ignores them (as the spec requires), and one that rejects them as invalid params gets `initialize` again without them. A v1 `usage_update` (always `used` + `size`) is a full v2 patch and passes through.
- **Spec MCP over ACP (`mcpServers` / `mcp/message`)** — pass client-side `McpHandlerLike` servers to `new AcpClient(transport, { mcpServers })`. Each gets a unique `serverId` and is automatically declared as `{ type: "acp", name, serverId }` on `session/new` and `session/resume` whenever the agent advertises `capabilities.session.mcp.acp` (or v1 `mcpCapabilities.acp`). Incoming `mcp/message` requests return `{ result }` or `{ error }` per `MessageMcpResponse`; incoming notifications are forwarded without replying. A handler gets the `sessionId` and `toolCallId` that the agent names as its second argument (`McpRequestContext`).
- **Session options before a session exists** — `client.sessionOptions({ cwd })` (`session/options`, gated on the agent's `capabilities.session.options`; `client.supportsSessionOptions`) returns the config options and commands a session would start with, for a model or mode picker shown before the first prompt. Pass `configOptions` to `newSession()` / `resumeSession()` to start with chosen values: they go with the setup request when the agent advertises the capability, and become one `session/set_config_option` each otherwise (v1 agents' `models` / `modes` included). An entry the agent does not know or accept is ignored either way, so read the values the session has from the response's `configOptions`. The BYOK agent supports both.
  For an agent without `session/options` (Antigravity) use `client.probeSessionOptions({ cwd })`: it asks the same where it can, and otherwise starts a session without MCP servers, never prompts it and deletes or closes it again. It needs no `initialize()` before, has a time limit (`timeoutMs`, `signal`), and passes the agent's "Authentication required" error (`-32000`) on. With `perModel: true` it also selects each model in that session once and returns the options (e.g. thought levels) each one has as `byModel`; an agent that answers `session/options` is not walked through, so `byModel` then has its default model only.

  ```ts
  const client = new AcpClient(transport);
  const { configOptions } = await client.probeSessionOptions({ cwd: "/work", timeoutMs: 20_000 });
  const model = findModelOption(configOptions); // { configId, currentValue, choices } or null
  client.dispose();
  ```
- **Capability-gated `systemPrompt` & `_meta` passthrough** — pass `systemPrompt` (a plain string wrapped as `{ mode: "append", content: [{ type: "text", text }] }`, or a full v2 `SystemPrompt`) to `newSession()` / `resumeSession()`; it is sent only when the agent advertises `capabilities.session.systemPrompt`. Pass `_meta` directly for agent-specific options such as Claude Code's `{ claudeCode: { options: { tools: [], strictMcpConfig: true } } }`.
- **In-browser `ByokAcpAgent`** — speaks ACP v2 natively over an in-memory transport with native browser CORS adapters for **OpenRouter / OpenAI / Ollama**, **Anthropic** (`provider: "anthropic"`, using `anthropic-dangerous-direct-browser-access`), and **Google Gemini** (`provider: "gemini"`): SSE streaming, reasoning/thinking chunks, multi-step tool loops, vision attachments (automatically forwarding tool-returned PNGs to vision models), embedded PDFs passed on as files, `AbortController` cancellation, `session/resume` with `replayFrom`, and optional `localStorage` persistence.
- **Model lists without provider upkeep** — the BYOK agent's Model option fills itself from the provider's `GET /models` (OpenAI's shape; OpenRouter's fields, plus the other spellings of Vercel AI Gateway, Anthropic and Gemini), with context size and prices where the list has them. `fetchModelList` / `parseModelList` / `isChatModel` are exported for your own pickers.
- **1-line MCP tool bridge** — `toolsFromMcpHandler(handler)` connects any standard MCP JSON-RPC handler directly into `ByokAcpAgent`.
- **Steer and queue (ACP prompt delivery, RFD #1261)** — `prompt(..., { delivery: "steer" | "queue", signal, onInserted })` for messages sent while the agent works, gated on the agent's advertised `capabilities.session.prompt.delivery`, with withdrawal via `$/cancel_request`; supported by the BYOK agent and surfaced in `AcpSessionStore` (`pending`, `withdraw`).
- **Decision models (an extension of ACP)** — `client.decide({ state, questions })` asks a small, fast model typed questions and gets probabilities, options, levels, extracted values and estimates back instead of prose, with every question type of OpenRouter's Decisions API; `client.decisionModels()` lists the models. Agent and decision backends are mix-and-match: pass a `DecisionProvider` (OpenRouter via `createOpenRouterDecisionProvider`, or an in-browser WebGPU/WASM Liquid d1 model via `acp-web/decisions/local`) to `AcpClient`, `ByokAcpAgent`, `startAcpBridge`, or `mountAcpChat`, or let the connected agent / bridge answer over ACP. See [Decisions](#8-decisions-typed-questions-to-a-decision-model).
- **Notices and compaction (ACP session notices, session compaction)** — `notice`, `compaction_update` and `compaction_summary_chunk` updates are typed, a v1 agent is told that the client takes them (`session.notices`, `session.compaction`; v2 needs no capability), `AcpSessionStore` keeps them (`notices` with `dismissNotice(id)`, `compactions` with their place in the conversation), and the chat shows them: what a hook says as a line to close, a compaction as a line between the messages with its summary to open.
- **Subagents (ACP subagent sessions)** — `subagent_update`, `session_message` and `session_message_chunk` updates are typed, a v1 agent is told that the client takes them (`subagents`; v2 needs no capability), `AcpSessionStore` keeps each subagent with its own conversation (`subagents`, `cancelSubagent(id)`), and the chat shows it as a card: what it does now, its task, tool calls and answer to open, a Stop button when the agent allows it, and its name on what it asks permission for.
- **Drop-in chat UI (`acp-web/ui`)** — `mountAcpChat(el)` / `<acp-chat>`: connection settings, streamed Markdown (`@pierre/words`, untrusted-output safe), optional code highlighting (`@pierre/highlights`), tool calls with diffs, permission prompts, model options and usage; page functions as MCP tools in a few lines.
- **Headless session store & React hook** — framework-agnostic `AcpSessionStore` (`subscribe` / `getSnapshot`) plus `useAcpSession` from `acp-web/react` (optional React ≥ 18 peer dependency, React StrictMode-safe).
- **Zero-dep stdio-to-WebSocket CLI bridge** — `acp-web bridge --agent <cmd> --mcp "npx formcad mcp"` implemented directly over `node:http` + `node:crypto` with RFC 6455 framing, automatic MCP server injection for both v2 (`session/new`, `session/resume`, `session/fork` with `type: "stdio"`) and v1 (`session/new`, `session/load` untagged), `--unset-env`, `/health` endpoint, and explicit `Origin` allow-listing.

## Installation

```bash
npm install acp-web
# or
bun add acp-web
```

## Quick Start

### 1. In-browser BYOK Agent (OpenRouter, Anthropic, Gemini, OpenAI, Ollama)

```ts
import { AcpClient, createByokTransport } from "acp-web";

const transport = createByokTransport({
  apiKey: userApiKey,
  // provider: "openai" (default: OpenRouter/OpenAI/Ollama) | "anthropic" | "gemini"
  provider: "openai",
  model: "~anthropic/claude-sonnet-latest",
  baseUrl: "https://openrouter.ai/api/v1",
  systemPrompt: "You are a helpful coding & CAD assistant.",
  storage: window.localStorage, // optional: persist sessions across page reloads
  tools: [
    {
      name: "get_time",
      description: "Returns the current ISO timestamp",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return new Date().toISOString();
      },
    },
  ],
});

// Direct Anthropic or Gemini browser CORS calls:
// createByokTransport({ provider: "anthropic", apiKey, model: "claude-sonnet-5-6" })
// createByokTransport({ provider: "gemini",    apiKey, model: "gemini-flash-latest" })

const client = new AcpClient(transport);
await client.initialize();
const { sessionId } = await client.newSession();

const turn = await client.prompt(sessionId, "What time is it?", {
  onUpdate(update) {
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      streamToUi(update.content.text);
    }
    if (update.sessionUpdate === "tool_call_update") {
      showToolBadge(update.title ?? update.toolCallId, update.status ?? "pending");
    }
  },
});

console.log(turn.messageId, turn.text, turn.usage);
```

#### The Model option: the provider's own list

Every BYOK session has a `model` config option (`configOptions`, change it with `client.setConfigOption(sessionId, "model", id)`). Without `availableModels`, its choices are the provider's own list, `GET ${baseUrl}/models`, loaded in the background when the first session starts; the session gets a `config_option_update` once the list arrives. With `availableModels` the list stays as given, unless `discoverModels: true` makes it the fallback shown until the provider's list arrives (and kept when it can't be loaded: offline, no key, CORS).

The list is read without code per provider: OpenAI's shape (`{ data: [{ id }] }`) with OpenRouter's fields (`name`, `description`, `context_length`, `pricing`, `architecture.output_modalities`) and the other spellings of the same facts (Vercel AI Gateway's `context_window` / `modalities` / `type`, Anthropic's `display_name`, Gemini's `models/…` names). What a list doesn't have is left out: plain OpenAI gives ids, OpenRouter context size and prices (shown in the option's description). Models that don't output text are filtered out, and lists above 20 models are grouped by vendor prefix (`anthropic/…`). With `storage`, a loaded list is reused for 24 hours.

Providers retire models: prefer an alias that goes on with the newest one, such as OpenRouter's
`~anthropic/claude-sonnet-latest` or Gemini's `gemini-flash-latest`. OpenAI's larger current models (GPT-6 Astra, GPT-6.1
Sol and later) call tools over its Responses API only, which this agent does not speak, so with tools they work through OpenRouter.

```ts
createByokTransport({
  apiKey,
  model: "~anthropic/claude-sonnet-latest",
  availableModels: [{ id: "~anthropic/claude-sonnet-latest", name: "Claude Sonnet" }], // until the list is there
  fallbackModels: ["anthropic/claude-sonnet-5.6"], // when the provider no longer lists `model`
  // true: provider list, availableModels as fallback | false: availableModels only | your own source:
  // discoverModels: async ({ baseUrl, apiKey, fetch }) => [{ id: "my-model", name: "My model" }],
  discoverModels: true,
  modelFilter: (m) => !m.id.endsWith(":free"), // default: isChatModel
  modelListTtlMs: 60 * 60 * 1000,
  describeBenchmarks: true, // the main benchmark indexes in the descriptions too, default: only in _meta
});
```

**Benchmarks (OpenRouter):** where the list has them, a model's choice carries `_meta["acp-web/benchmarks"]`: `{ indexes?: { coding_agent: 60, intelligence: 65, legal: 69, … }, elo?: { models: { website: 1387, … }, agents: { … } } }` (`ModelBenchmarks`), for a client that sorts by them or shows them its own way. `indexes` are [Artificial Analysis](https://artificialanalysis.ai)' (OpenRouter asks to name them as the source where they are shown), `elo` is from [Design Arena](https://www.designarena.ai) and only comparable within a category. `describeBenchmarks: true` also adds the two main ones to the description: `1M context · $4 / $20 per 1M tokens · coding 60, intelligence 65 (Artificial Analysis)`. The chat UI turns it on (off with `byokOptions: { describeBenchmarks: false }`), and shows the first line of the picked model's description below it, whatever agent it comes from (`::part(model-facts)`).

**Effort (OpenRouter):** a model whose list entry has reasoning levels (OpenRouter's `reasoning.supported_efforts`) gets an Effort option (`configId: "effort"`, category `thought_level`): `Default` (the model's own, e.g. "Default (medium)") plus its levels from least to most. A picked level is sent as `reasoning: { effort }`, which OpenRouter maps to each upstream provider; switching to a model without that level goes back to `Default`. Other lists report reasoning in other shapes and fields, so the option is OpenRouter-only for now. OpenRouter's batch-only variants (`…:batch`, no chat endpoint) are left out of the Model option.

**Usage and cost:** after every model call the agent sends ACP's `token_usage` (unstable): what that call used, with the model's id, and `thoughtTokens` and `cachedReadTokens` / `cachedWriteTokens` when the API reports them (OpenAI's `completion_tokens_details` / `prompt_tokens_details`). A turn's `usage` is the sum of its calls; the idle state still carries it for clients that do not read `token_usage`. Each call is followed by a `usage_update`: `used` (tokens in context after the call), `size` (the model's context window, from the model list or `availableModels[].contextLength`; `null` while it is unknown), `cost`, the session's total so far in USD, summed from OpenRouter's per-call `usage.cost`, and `cumulativeUsage`, the session's tokens so far, in total and per model (stored with the session, like the cost). In ACP v2 a `usage_update` is a patch (omitted keeps the last value, `null` clears it): switching to a model whose context window is unknown sends `size: null`, so a client stops showing the old window. `AcpSessionStore` folds the patches into `context` (`{ used, size, cost }`, `null` for a cleared value, plus `cumulativeUsage` while the agent reports one); `applyUsageUpdate(prev, update)` does the same for your own state.

**Prompt caching:** requests to Claude (OpenRouter's `anthropic/…` models and `provider: "anthropic"`) ask for Anthropic's automatic prompt caching (`cache_control`, 5 minutes), so the steps of a tool loop read the instructions and messages before them from the cache. OpenAI and Gemini do that without being asked.

**Quota (OpenRouter, unstable):** with OpenRouter's API the agent advertises ACP's `quota` capability and answers `quota/status` from `GET /key` and `GET /credits`, read with the user's key. A snapshot has the pools OpenRouter reports data for, amounts in USD, nothing made up:

| Pool (`poolId`) | Meters | From |
| --- | --- | --- |
| `credits` "Credits" | `balance`: `used`, `limit`, `remaining` USD | `/credits`: `total_usage`, `total_credits` (and their difference). OpenRouter documents it as needing a management key; when it is refused, the pool is left out |
| one per budget scope: `key_limit` "API key limit", `member`, `api_key`, `workspace`, `workspace_default_member`, `workspace_default_key` | one per reset interval (`daily` / `weekly` / `monthly`, `total` for a lifetime budget): `used`, `limit`, `remaining` USD, `window`, `resetsAt` | `/key`: `budgets[]` (`spend_usd`, `limit_usd`, `remaining_usd`, `reset_interval`, `resets_at`), in enforcement order; a key `limit` without its budget entry from `limit` / `limit_remaining` / `limit_reset` |
| `free_models` "Free model requests" | `daily`: `used`, `limit`, `remaining` requests, resets at 00:00 UTC | `/key`: `free_model_daily_requests` |

The credits pool links OpenRouter's credits page and the budget pools its keys page (`url`, the pool's usage page). A client should offer a pool's `url` only as a link the user follows, and only when `quotaPoolUrl(pool)` returns it (`http(s)`); the chat UI shows it as `↗` beside the usage line.

A meter at or below zero remaining is `exceeded` and its pool `exhausted`; otherwise pools are `available` and closeness to a limit is left to the client. Once the client has asked for a snapshot, the agent reads the quota again after every turn and sends `quota/status_update` only when it changed. A model request refused with OpenRouter's `402` / `403` for a spent key limit, budget or balance (`error.metadata.limit_source`) ends the turn with `QUOTA_EXCEEDED` (`data`: `poolId`, `meterId`, `resetsAt`), after a snapshot showing it; rate limits (`429`) and the in-flight budget stay ordinary errors. Other providers have no quota endpoint for an API key: no `quota` capability. `quota: false` turns it off, `quota: async ({ baseUrl, apiKey, fetch }) => pools` brings your own source; `fetchOpenRouterQuota` / `parseOpenRouterQuota` are exported.

### 2. Wire an In-Browser MCP Handler to BYOK or an External Agent (MCP over ACP)

**With `ByokAcpAgent`** (runs tools directly in the browser loop, attaching returned PNGs for vision models):

```ts
import { createMcpHandler } from "formcad/mcp";
import { AcpClient, createByokTransport } from "acp-web";

const transport = createByokTransport({
  apiKey: userOpenRouterKey,
  model: "~anthropic/claude-sonnet-latest",
  mcpHandlers: [createMcpHandler()],
});

const client = new AcpClient(transport);
await client.initialize();
const { sessionId } = await client.newSession();
const turn = await client.prompt(sessionId, "Design a 60mm NEMA-17 mounting plate and render a preview.");
// turn.images contains the rendered PNGs; the model already inspected them visually!
```

**With an external ACP agent (e.g. `claude-agent-acp` over the local bridge)** using **MCP over ACP** (`mcpServers` + `systemPrompt` + `_meta` for Claude Code):

```ts
import { createMcpHandler } from "formcad/mcp";
import { AcpClient, createWebSocketTransport, approveAllPermissions, rejectAllPermissions } from "acp-web";

const client = new AcpClient(createWebSocketTransport("ws://127.0.0.1:4174"), {
  // Automatically declared as { type: "acp", name: "formcad", serverId } on session/new & session/resume
  // when the agent advertises capabilities.session.mcp.acp (or v1 mcpCapabilities.acp).
  mcpServers: {
    formcad: createMcpHandler(),
  },
  onPermissionRequest: async (params) =>
    confirm(`Allow the agent to run: ${params.title}?`)
      ? approveAllPermissions(params)
      : rejectAllPermissions(params),
});

await client.initialize();
const { sessionId } = await client.newSession({
  cwd: "/",
  // Sent as { mode: "append", content: [{ type: "text", text }] } only when the agent advertises
  // capabilities.session.systemPrompt (dropped otherwise).
  systemPrompt: "You are a CAD assistant. Use only the formcad MCP tools.",
  // Claude Code-specific options: disable built-in tools & global MCP config so only formcad is exposed.
  _meta: {
    claudeCode: {
      options: { tools: [], strictMcpConfig: true },
    },
  },
});

const turn = await client.prompt(sessionId, "Make the plate 60 mm wide.");
```

A permission request can end without an answer: the agent withdraws it (`$/cancel_request`), the user cancels
the turn of a v1 agent, or the connection closes. The client answers `cancelled` then and aborts the
`signal` in the second argument of `onPermissionRequest` and `onElicitationRequest`, so a dialog can
close: `onPermissionRequest: (params, { signal }) => …`.

### 3. Connect to a Remote Streamable HTTP ACP Server

```ts
import { AcpClient, createHttpSseTransport } from "acp-web";

const transport = createHttpSseTransport("https://contexter.net/api/acp", {
  headers: { Authorization: `Bearer ${apiKey}` },
});
const client = new AcpClient(transport);

await client.initialize();
const { sessionId } = await client.newSession();
const turn = await client.prompt(sessionId, "Summarize my open project notes.");

client.dispose(); // ends the streams and sends DELETE (which also stops a running turn)
await transport.closed; // before a Node process exits: the server has the DELETE
```

The transport follows ACP's [Streamable HTTP RFD](https://agentclientprotocol.com/rfds/streamable-http-websocket-transport)
as the official SDK's `AcpServer` speaks it: `initialize` is answered in its POST with an
`Acp-Connection-Id` header, which every later request carries; other POSTs get an empty 202 and
their answers come on long-lived `GET` event streams, one for the connection and one per session
(`Acp-Session-Id`), opened as soon as a session is created or with the first message for a
resumed one. POSTs go out one at a time, in order, without waiting for a session's stream to
open (the server keeps its messages until it is read). An agent request is answered on the
session of the stream that brought it. ACP cannot resume a dropped stream yet (no event ids;
`Last-Event-ID` is deferred), so what a lost stream costs depends on what it carried:

- the connection's stream, or a session's while a turn runs in it: the transport closes with
  the reason (`onClose`), and the client's pending requests and turns reject instead of waiting
  forever; reconnect with a new transport and `resumeSession`;
- an idle session's stream (ended, or refused with 404 for an unknown session): only that
  session's pending requests fail, and its next message opens the stream again;
- after `closeSession` the transport stops reading the session's stream itself.

In a browser on another origin the server must expose the header
(`Access-Control-Expose-Headers: Acp-Connection-Id`). A server that answers `initialize` without
that header is spoken to the older way: every POST's replies come in its own response (JSON, or
SSE events dispatched as they arrive; a request whose response holds no answer for it fails, and a
turn whose response ends too early ends with an error), and an `Acp-Session-Id` /
`Mcp-Session-Id` header it returns is sent back.

### 4. Connect to a Local Stdio ACP Agent (v2 or v1, with optional `--mcp` injection)

Run the zero-dependency loopback bridge locally:

```bash
npx acp-web bridge \
  --agent claude-agent-acp \
  --unset-env ANTHROPIC_API_KEY \
  --mcp "npx formcad mcp" \
  --allow-origin https://phil65.github.io
# or with agent flags:
npx acp-web bridge --agent gemini --arg --experimental-acp --port 4174
```

The agent inherits the bridge's environment. `--unset-env NAME` (repeatable) removes a variable first:
Claude Code bills `ANTHROPIC_API_KEY` when it is set instead of using your Claude subscription
login, so the bridge warns when a Claude agent would receive it.

With `OPENROUTER_API_KEY` in its environment the bridge also answers the page's
[decisions](#8-decisions-typed-questions-to-a-decision-model), whatever the agent; `--no-decisions` turns that off.

The agent runs in the bridge's working directory (the folder you start it in, or `--cwd <dir>`).
`GET /health` reports it as `cwd`, so a web page, which can't know paths on your machine, can use it
as the ACP session `cwd`. It answers only requests to `localhost`, an address or the name given with `--host`.

You can also embed the bridge programmatically in Node.js:

```ts
import { startAcpBridge } from "acp-web/bridge";

const bridge = await startAcpBridge({
  agentCommand: "claude-agent-acp",
  port: 4174,
  allowOrigins: ["https://my-app.example.com"],
});
console.log("Bridge listening on", bridge.url);
```

#### From Node.js or Bun without the bridge: `acp-web/stdio`

A script talks to a local agent directly over stdio with `createStdioTransport`, and can serve it
in-process MCP servers over ACP. For example an eval that lets Claude Code (on the Claude
subscription login) build with an in-process tool server, with Claude Code's own tools, settings
and system prompt turned off:

```ts
import { AcpClient, approveAllPermissions } from "acp-web";
import { createStdioTransport } from "acp-web/stdio";

const transport = createStdioTransport({
  command: "claude-agent-acp",
  unsetEnv: ["ANTHROPIC_API_KEY"], // the subscription login, not an API key
  cwd: emptyDir,
});
const client = new AcpClient(transport, {
  onPermissionRequest: approveAllPermissions,
  mcpServers: { cad: createMcpHandler() }, // MCP over ACP: the agent calls back into this process
});
await client.initialize();
const { sessionId, configOptions } = await client.newSession({
  cwd: emptyDir,
  systemPrompt: { mode: "override", content: [{ type: "text", text: instructions }] },
  _meta: { claudeCode: { options: { tools: [], settingSources: [], strictMcpConfig: true } } },
});
await client.setConfigOption(sessionId, modelOptionId, "haiku");
const turn = await client.prompt(sessionId, task);
client.dispose(); // ends the agent process; `await transport.exited` for its exit code
```

The transport warns (`onWarning`, default `console.warn`) when `ANTHROPIC_API_KEY` would reach a
Claude agent. Its types name no Node types, so a consumer needs no `@types/node`.

#### Permissions

Before a local agent runs a shell command or edits a file it sends `session/request_permission`
(v2 shape: `{ sessionId, title, description?, subject?, options }`; v1 requests are normalized
automatically by the compat layer). `AcpClient` answers it with `onPermissionRequest`; **without a
handler every request is rejected**, so a page connected to the bridge cannot make the agent act
without someone agreeing. Ask the user, or pass `onPermissionRequest: approveAllPermissions` to
auto-approve explicitly only where the agent may act unattended. The in-browser BYOK agent never
requests permissions.

An agent may ask with little more than a tool call's id (codex-acp does), so the handler gets
`subject.toolCall` with everything the agent sent about that call before: title, `rawInput`,
`locations` and `content` with its diffs. A handler that asks a person should show all of it: the
whole input, and for a file edit the lines that change. A diff has them as `patch.text` (ACP v2) or
as `oldText` and `newText` (v1 agents, kept by the compat layer); `renderDiffView(diff, element,
{ complete: true })` from `acp-web/ui` shows either. The chat's own prompt does this: it shows the
input and the changes in full, in a scroll area, and marks invisible and direction-changing
characters with their code point.

### 5. React Hook (`acp-web/react`) & Headless `AcpSessionStore`

```tsx
import { createByokTransport } from "acp-web";
import { useAcpSession } from "acp-web/react";

export function ChatPanel({ apiKey }: { apiKey: string }) {
  const { messages, pending, status, send, withdraw, cancel, setModel } = useAcpSession({
    resetKey: apiKey,
    createTransport: () =>
      createByokTransport({ provider: "anthropic", apiKey, model: "claude-sonnet-5-6" }),
  });
  // Render messages (text, thoughts, toolCalls, images) and call send("...")!
}
```

The hook always calls the callbacks of the last render (`onPermissionRequest`, `onUpdate`, …), so they may
read state. What a session is made with (`createTransport`, `sessionParams`, `mcpServers`, …) counts from
the next connect on: change `resetKey` to start a new session with it now.

A tool call (`CollectedToolCall`, in `turn.toolCalls` and the store's messages) carries its
content blocks as `content` and its ACP `diff` content (changed files and an optional patch) as
`diffs`.

`AcpSessionStore` / `useAcpSession` also hold the agent's quota snapshot as `quota` (`null` without
the `quota` capability; fetched after `initialize`, replaced by each `quota/status_update`;
`refreshQuota()` asks again, e.g. when a quota panel opens), and the agent's slash commands as
`availableCommands` (from `session/new` and `available_commands_update`). A user message lists
the resources it carries (`resource` and `resource_link` blocks) as `resources`.

When the connection is lost, `status` is `"error"` with the reason in `error`, and the messages stay.
The next `send()` (or `connect()`) calls `createTransport` again and goes on with the session
(`session/resume`). An agent that no longer has it gets a new one: `sessionId` changes, and the agent
does not know the earlier messages. `AcpClient` reports the loss with `onClose(listener)` and `closed`.
`send()` resolves with `false` when the agent did not take the message. It is then neither in
`messages` nor in `pending`, so put its text back into your input.

### 6. Steer and Queue: Messages Sent While the Agent Works

ACP's prompt delivery ([RFD #1261](https://github.com/agentclientprotocol/agent-client-protocol/pull/1261),
still unstable) lets a user write while a turn runs and say what should happen to the message:

- **`steer`**: the agent inserts it into the running turn at its next safe point (for example after
  the running tool calls, before the next model request) and changes course without starting over.
- **`queue`**: the agent holds it until the running turn ends; then it starts its own turn.

Agents advertise what they support (`capabilities.session.prompt.delivery`); `client.promptDelivery`
lists it (`[]` for agents without it, including every ACP v1 agent). Sending a value the agent did
not advertise rejects locally with `AcpError` `-32602`.

```ts
const turn = client.prompt(sessionId, "Fix the flaky test");

// Later, while that turn runs:
const steer = client.prompt(sessionId, "The bug is in retry.ts", {
  delivery: "steer",
  onInserted: (messageId) => console.log("in the conversation:", messageId),
});
const withdraw = new AbortController();
const queued = client.prompt(sessionId, "Then run the tests", {
  delivery: "queue",
  signal: withdraw.signal, // withdraw.abort() takes it back while it waits
});
```

What the promises mean:

- `prompt()` resolves when the message's turn reports `idle`, with what the agent did **from the
  message's insertion on**: a steered message shares the running turn's end (and its summary is the
  rest of that turn), a queued message gets the summary of its own turn.
- Insertion can come long before the turn ends (a queued message may wait minutes):
  `onInserted(messageId)` reports it.
- Aborting `signal` while the message waits sends `$/cancel_request`; `prompt()` rejects with
  `AcpError` code `-32800` (`REQUEST_CANCELLED`) and nothing was inserted. Once inserted, aborting has
  no effect.
- `client.cancel(sessionId)` stops the running turn, not the waiting messages: waiting steers start
  the next turn right away, then queued messages follow. Withdraw them first to drop them as well.
- A closed connection drops waiting messages; their `prompt()` rejects.

`AcpSessionStore` / `useAcpSession` expose the same: `promptDelivery`, `send(text, { delivery })`
while earlier messages are outstanding (`status` is `"streaming"`, or `"connecting"` for the first send; without `delivery` it steers when the agent can, else queues; an agent
that supports neither sets `error`), `pending` for
messages the agent has not inserted yet (they move into `messages` when inserted, and the assistant's
reply after a steer continues in a new assistant message), `withdraw(pendingId)`, and `cancel()`,
which keeps pending messages. The in-browser BYOK agent supports both values: queued prompts run
after the turn, steers go in between model requests (after the running tool calls).

**Notices and compactions.** An agent's `notice` updates (an MCP server that is not there, what a
hook says) are in `notices`, oldest first: `{ id, severity, title, description?, count }`. They are
not part of `messages` and stay until `dismissNotice(id)`; one that says the same as one still shown
counts up, and only the newest five are kept. A context compaction (`compaction_update`,
`compaction_summary_chunk`) is one entry of `compactions`: `{ id, status, summary, error?, after }`,
where `after` is the id of the message it follows (`null` before the first) and `summary` is
Markdown, empty when the agent tells none. What the agent says after it begins a new assistant
message. A v1 agent sends both only to a client that names `session.notices` and
`session.compaction`, which the v1 layer always does; a client that reads neither `notices` nor
`compactions` then doesn't get them as text in the answer either.

**Subagents.** An agent that shows its subagents (Claude Code does) announces each as a child
session, and its messages and tool calls come with that session's id. They are in `subagents`, in the
order they were announced, and not in `messages`: `{ sessionId, parentSessionId, title, description,
cwd, state, cancellable, messages, compactions, configOptions, context, after }`. `messages` has the
same shape as the session's own, `after` is the id of the parent's message it follows, and
`parentSessionId` is another subagent's for a nested one. `state` is the last `state_update`; `null`
means that nothing is known now (a lost connection, a replayed conversation). A message with the role
`session` is one between two sessions, such as a subagent's task or its answer, with
`senderSessionId` and `recipientSessionId`. `cancelSubagent(sessionId)` stops one that is
`cancellable`; the client can do nothing else with a subagent. A permission request of a subagent has
its `sessionId`. The store's `onUpdate` only sees the session's own updates.

### 7. Drop-in Chat UI (`acp-web/ui`)

A small chat sidebar for any page, built on `AcpSessionStore` and the standards underneath it:
page functions are MCP tools, the conversation is ACP. With no options it has connection settings
(an API key in the browser, the local bridge, or a remote ACP server), streamed Markdown, tool calls,
permission prompts, the agent's options (model, mode, effort, …), and usage and cost.

The one-liner (from a CDN, no build step):

```html
<script type="importmap">
  {
    "imports": {
      "acp-web/ui": "https://cdn.jsdelivr.net/npm/acp-web@0.15.0/dist/ui/index.js",
      "@pierre/words": "https://cdn.jsdelivr.net/npm/@pierre/words@0.3.0/dist/index.js",
      "@pierre/words/html": "https://cdn.jsdelivr.net/npm/@pierre/words@0.3.0/dist/html.js"
    }
  }
</script>

<acp-chat title="Box agent" system-prompt="You control the colored box on this page."></acp-chat>
<div id="box" style="width: 200px; height: 200px; background: tomato"></div>

<script type="module">
  import { defineAcpChatElement } from "acp-web/ui";

  defineAcpChatElement();
  document.querySelector("acp-chat").chat.addTool({
    name: "set_box_color",
    description: "Sets the color of the box (any CSS color).",
    inputSchema: { type: "object", properties: { color: { type: "string" } }, required: ["color"] },
    handler: ({ color }) => {
      document.getElementById("box").style.background = color;
      return `The box is now ${color}.`;
    },
  });
</script>
```

That is the whole demo ([`examples/quick-demo.html`](examples/quick-demo.html)). A page tool's
`handler` returns a string, an object (sent as JSON), or ACP content blocks (text, images).
Prompt templates and resources work the same way (see *Prompts and resources* below).
Page tools become one in-browser MCP server, served like any `McpHandlerLike` you pass in
`mcpServers` (e.g. formcad's `createMcpHandler()`): to the BYOK agent directly, to bridge and remote
agents over ACP (`mcp/message`). An agent without MCP over ACP can't receive them: the chat says so
in a notice, `chat.toolsAvailable` is `false` and the element dispatches `acp-tools-unavailable`
(likewise a notice when an agent doesn't accept the system prompt).

With options, `mountAcpChat(element, options)` (the element is the same function underneath):

```ts
import { mountAcpChat } from "acp-web/ui";

const chat = mountAcpChat(document.getElementById("chat")!, {
  title: "CAD assistant",
  systemPrompt: () => `You edit the part in the viewport. Units: ${units}.`,
  tools: [{ name: "get_selection", description: "The selected face", handler: () => viewer.selection() }],
  mcpServers: () => ({ formcad: createMcpHandler() }), // full MCP servers, by name
  getContext: () => (viewer.selection() ? `Selected: ${viewer.selection()}` : null), // added to each message
  prompts: [{ name: "fillet", arguments: [{ name: "radius", required: true }], template: "Fillet the selected edges, r = {radius} mm." }],
  resources: [{ uri: "cad://recipe", name: "Current recipe", mimeType: "application/json", read: () => JSON.stringify(recipe) }],
  attachments: [{ label: "Send view", capture: () => canvas.toDataURL("image/png") }],
  starterPrompts: [{ label: "Add a hole", prompt: "Add a 5 mm hole in the middle." }],
  toolRenderers: { render_preview: ({ toolCall, element }) => showPreview(element, toolCall) },
  storageKey: "my-app:chat", // settings and keys, in localStorage
  closable: true, // a drawer: open() / close(), a close button, starts closed
});
chat.element.addEventListener("acp-tool-result", (e) => refreshView(e.detail.toolCall));
chat.open();
```

| Option | |
| --- | --- |
| `systemPrompt` | string or function; sent as ACP `systemPrompt` (BYOK included) |
| `tools`, `chat.addTool(tool)` | page tools (MCP tools): `{ name, description?, inputSchema?, annotations?, ui?, handler(args) }` (`ui`: see *A page for a tool* below) |
| `mcpServers` | full MCP servers by name, or a function giving them before each connect |
| `prompts`, `chat.addPrompt(prompt)` | prompt templates (MCP prompts) in the `/` menu: `{ name, title?, description?, arguments?, template }` |
| `resources`, `chat.addResource(resource)` | resources (MCP resources) for the `@` picker: `{ uri, name, title?, description?, mimeType?, read() }` |
| `getContext` | page context for each message: a string (added as text, shown in the message) or `{ uri, name?, mimeType?, text \| blob }` (sent as a resource) |
| `attachments` | composer toggles that attach an image (a data URL) to the next message; left out, with a notice, for an agent that doesn't advertise images |
| `fileAttachments` | let the user attach images (PNG, JPEG, WebP, GIF), PDFs, and text/code files in the composer via clipboard paste, drag-and-drop, and an Attach button (default `true`) |
| `toolRenderers` | your own content in a tool call's card, by tool name (`"*"` for all) |
| `highlight` | code highlighting with `@pierre/highlights` (optional peer dependency): `true` or `{ langs, themes, load }` (bundled apps need `load`); off by default |
| `ghost` | ghost-text autocomplete in the composer: `{ source?: "words" \| "byok" \| "builtin" \| fn, judge?, judgeThreshold?, debounceMs?, minChars?, maxTokens?, model? }`; off by default (see *Ghost text* below) |
| `renderMarkdown`, `highlightCode` | replace the Markdown renderer, or your own code highlighting (returns escaped HTML) |
| `renderDiff` | replace the view of a tool call's `diff` content |
| `modes`, `providers`, `defaultSettings`, `storage`, `storageKey` | which connections and BYOK providers are offered, and where settings are kept |
| `appName`, `appUrl` | what OpenRouter's activity page calls the app (default: the title and the page's address) |
| `byokOptions`, `sessionMeta`, `clientInfo`, `prepare`, `createTransport`, `fetch` | connection details (e.g. `maxSteps`, Claude Code `_meta`, an async setup step) |
| `onPermissionRequest` | answer permission requests yourself (default: a prompt in the chat) |
| `emptyState`, `starterPrompts`, `placeholder`, `title`, `badge` | text |
| `voice` | `false` hides the "Talk" button that agents with voice calls get (see *Voice calls* below) |
| `closable`, `open`, `theme`, `styles`, `allowRemoteImages` | layout and look |
| `debug`, `chat.mountLog(element)` | for developing: a log of the raw ACP messages (see *Debugging* below); off by default |

Methods: `send(text)`, `cancel()`, `newSession()`, `resume(sessionId)`, `connect()`, `open()`, `close()`, `toggle()`,
`setSystemPrompt()`, `addTool()`, `addPrompt()`, `addResource()`, `updateSettings()`,
`showSettings()`, `setFetch()`, `mountLog()`, `focus()`, `destroy()`; `store` is the current `AcpSessionStore`.
Events on the element (bubbling, composed): `acp-message`, `acp-tool-call`, `acp-tool-result`,
`acp-turn-end`, `acp-error`, `acp-connect`, `acp-tools-unavailable`, `acp-prompt-run`,
`acp-resource-attached`, `acp-context-fallback`, `acp-open`, `acp-close`, and with `ghost`
`acp-ghost-suggestion` (`{ text, source }`) and `acp-ghost-accepted` (`{ text, source, partial }`).
`acp-connect` comes with each session that starts, also with one that replaces a lost one.

**Going on with a conversation.** Keep the session's id when the chat connects, and resume it later,
e.g. after a reload. The agent has to support `session/resume`, or `session/load` if it speaks ACP v1 (with
only v1's `session/resume` the session goes on, but its past is not shown). The replayed past fires no
events:

```ts
el.addEventListener("acp-connect", (e) => localStorage.setItem("chat", e.detail.snapshot.sessionId));
const last = localStorage.getItem("chat");
if (last) await chat.resume(last).catch(() => {}); // gone: the next message starts a new session
```

**Prompts and resources.** Page prompts and resources are MCP prompts and resources of the same
in-browser MCP server as the page tools, and the composer offers them:

- Typing `/` opens a menu of the page's prompts and the agent's own slash commands (ACP
  `available_commands_update`); typing filters it, arrows move, Enter or Tab picks, Esc closes.
  A page prompt is filled in here and sent as the user's message, so it works with every agent; one
  with arguments asks for them first, in the composer (`/explain fillets` fills a prompt's first
  argument directly). An agent command is inserted as `/name ` and sent as text, the way ACP agents
  read commands. A page prompt wins over an agent command of the same name typed in full.
- Typing `@` opens a picker of the page's resources; a picked one shows as a chip above the input
  (removable) and goes with the next message as an ACP `resource` block (`{ uri, text | blob,
  mimeType }`), read when the message is sent.
- An agent that doesn't advertise `promptCapabilities.embeddedContext` (v2: `session.prompt`) gets
  the resource as a text block (`[Resource: name <uri>]` and the text; an image as an image
  block), and the chat shows a notice and dispatches `acp-context-fallback` (`{ uri, name, source,
  sentAs, reason }`); bytes it can't take and resources that fail to read are named in the message
  instead, with the same notice and event (images have no `uri` and the source `attachment`).
  Nothing is left out without a word.
- `getContext` returning `{ uri, text }` (or `blob`) sends the page context as a resource each
  turn, by the same rules; a string is added as text as before.
- Agents that read MCP prompts and resources get them over MCP too (`prompts/list`, `prompts/get`,
  `resources/list`, `resources/read`), over ACP (`mcp/message`) like the tools. The BYOK agent uses
  only the tools; the composer covers prompts and resources for it.

```html
<script type="module">
  import { defineAcpChatElement } from "acp-web/ui";

  defineAcpChatElement();
  const chat = document.querySelector("acp-chat").chat;
  chat.addPrompt({
    name: "theme",
    description: "Color the box for a mood",
    arguments: [{ name: "mood", description: "e.g. calm, loud", required: true }],
    template: "Pick a color for the box that feels {mood}, and set it.",
  });
  chat.addResource({
    uri: "page://box",
    name: "Box",
    mimeType: "application/json",
    read: () => JSON.stringify({ color: getComputedStyle(document.getElementById("box")).backgroundColor }),
  });
</script>
```

A `template` is a string with `{arg}` placeholders or a function `(args) => string | ContentBlock[]`
(sync or async); `read()` returns a string or a `Uint8Array` (sent base64-encoded as `blob`).
Page prompts and resources are text in the chat: names, descriptions and values are never
interpreted as HTML.

**A page for a tool (MCP Apps).** A tool may bring an HTML page that the chat shows in the tool's card, e.g. a
chart, a form or a 3D viewer ([MCP Apps](https://github.com/modelcontextprotocol/ext-apps)):

```ts
mountAcpChat(el, {
  tools: [
    {
      name: "show_sales",
      description: "Shows the user a chart of a month's sales",
      inputSchema: { type: "object", properties: { month: { type: "string" } } },
      handler: ({ month }) => ({ rows: sales(month) }), // the agent reads it as JSON, the page as `structuredContent`
      ui: chartHtml, // or { html, csp, visibility }
    },
    // Only for pages: the agent doesn't see it. Read-only, so the user isn't asked.
    { name: "refresh", handler: () => ({ rows: sales() }), annotations: { readOnlyHint: true }, ui: { visibility: ["app"] } },
  ],
});
```

`chartHtml` is a whole document. It speaks the MCP Apps protocol, most easily with the `App` class of
`@modelcontextprotocol/ext-apps`, bundled into the page:

```ts
const app = new App({ name: "sales", version: "1.0.0" });
app.ontoolinput = ({ arguments: input }) => setTitle(input.month);
app.ontoolresult = ({ structuredContent }) => draw(structuredContent.rows);
await app.connect(); // then app.getHostContext(): theme, colors, fonts
refreshButton.onclick = async () => draw((await app.callServerTool({ name: "refresh" })).structuredContent.rows);
```

Servers in `mcpServers` do the same with `_meta.ui.resourceUri` on the tool and `resources/read`; they hear of
the extension in the client's capabilities. Servers that the agent connects to itself can't show pages yet.

- The page may call tools of its own server, but not those with `visibility: ["model"]`. Unless a tool has
  `readOnlyHint: true`, the chat asks the user first (always in the chat, also with `onPermissionRequest`).
- Links open in a new tab, `http(s)` only and only after a click in the page. What the page wants to say
  (`app.sendMessage`) goes into the input; the user sends it.
- The page belongs to the call that the agent names (`sessionId` and `toolCallId` of `mcp/message`; the BYOK agent
  and the Claude and Codex adapters send them). Without them the card stays a normal one. So it does after a
  reload or `resume()`, since the agent's replay does not have the page's result, and when the page can't be shown (a
  `console.warn` says why).

*What the sandbox guarantees.* The page runs in a frame with an origin of its own that is nobody's: it can't reach
the site's DOM, cookies or storage, nor navigate it, open windows or send forms. It loads from and connects to
only the origins in `ui.csp` (`connectDomains`, `resourceDomains`, `frameDomains`, `baseUriDomains`), by default
none, and can't leave for another address itself, except for those in `frameDomains`: a page from there can take
its place, without this CSP, and ask the chat for what it could. Name only origins there that you trust like the page.

*What it doesn't.* Browsers have no working rule against WebRTC, and Firefox opens a bare connection for
`<link rel="preconnect">`, so a hostile page could still send out what it was given: the tool's input and result, not
the site's data. It can use the CPU, and show anything in its card. It has no camera, microphone, storage or
`eval`. The site's own CSP applies to the page as well: one that forbids inline scripts leaves the normal card, and one that
limits `connect-src` or `img-src` limits the page too.

**Voice calls.** With an agent that offers them the composer has a "Talk" button: the user speaks
with the agent, sees what was said above the input, and what they ask for runs as turns of the
session, permission prompts included. [agentpool](https://github.com/phil65/agentpool)'s Codex agent does
so far, over an extension of its own: `agentCapabilities._meta.agentpool.realtime.transports` has
`"webrtc"`, and `_agentpool/realtime/start` answers the browser's WebRTC offer. The audio goes
straight between the browser and the agent's model provider, not over ACP. The browser asks for the
microphone at the first call; that needs HTTPS or localhost, and in an iframe `allow="microphone"`.
The microphone is off as soon as either side hangs up, the session changes or the chat closes.

**Debugging.** With `debug: true` (`<acp-chat debug>`) the chat records its ACP messages as they go over
the transport, from `initialize` on: the last 2000, in memory only. A v1 agent's messages show as it
sends them, before they are translated. Without the option nothing is recorded and nothing shows. The log is
in three places, also at the same time:

- in the chat: "Log" in the header puts it in the place of the messages. The composer stays, and so do
  permission requests and errors, below the log.
- in a window of its own: "↗" in that log.
- in the page: `const remove = chat.mountLog(element)` shows it in an element with a height, beside the chat.

A request and its answer are one row, with the time between them; so are the chunks of a stream that
follow each other (`×38`). A click shows the messages as JSON, the arrow keys go from row to row. The
filter looks at methods, details and the JSON. "Copy" copies what the filter shows as JSON lines
(`{ at, direction, message }`) without the values of fields that usually hold credentials: names that end like
`authorization`, `cookie`, `token`, `secret`, `password` or `apiKey`, and everything in `headers` and
`env`. Secrets in other places stay in the copy (a prompt, a file, a tool's output, a command line, a
URL), and the log on the screen hides nothing. The BYOK agent's requests to the model's API are not ACP, so
they are not in the log; the browser's network tab has them.

For your own client, `MessageLog` records any transport:

```ts
import { AcpClient, MessageLog, createWebSocketTransport } from "acp-web";

const log = new MessageLog(); // { maxMessages: 2000, maxChars: 20_000_000 }
const client = new AcpClient(log.tap(createWebSocketTransport("ws://127.0.0.1:4174")));
log.subscribe(() => console.log(log.entries.at(-1)));
```

**Ghost text.** With the `ghost` option the composer suggests how the message goes on, in grey
after the caret, Copilot-style. It is off by default and `acp-web/ui/ghost` (about 6 KB gzip)
is loaded only when the option is set; the settings get a "Suggest completions" checkbox (kept with
the other settings). It starts on unless the source or judge is `"byok"`. The user turns on
those paid requests (a page can pass `defaultSettings: { ghostText: true }`).

```ts
import { createOpenRouterDecisionProvider } from "acp-web";

mountAcpChat(el, { ghost: { source: "words" } }); // free, on this device
mountAcpChat(el, { ghost: { source: "byok" } }); // or "builtin", or your own function

// Gemini Decision picked words better than the default Jev in our trial.
const judge = createOpenRouterDecisionProvider({ apiKey, model: "google/gemini-decision-2" });
mountAcpChat(el, { ghost: { judge, judgeThreshold: 0.5 } }); // just words, or add a source
```

- After two letters, `"words"` (the default source) finishes a word from earlier prompts and the
  last reply, favouring what followed the same one or two words. With another source a confident
  word appears at once and stays if the source disagrees. Agreement can extend it. The browser
  keeps the last 200 sent prompts with the settings (`storage: null` for this page only).
- With `judge`, the composer waits for a `DecisionProvider` (local models too) to choose among
  the words and the source's first word. It gets those words, the end of the last reply and the
  draft with a gap. Above `judgeThreshold` (default 0.5) you see the chosen word, or the whole
  suggestion if the source wins. A lone local word needs to clear the same threshold on its own.
  `judge: "byok"` uses Gemini Decision with the chat's OpenRouter key. Without that connection,
  or if a judge fails or refuses, the usual suggestions apply.
- `"byok"` sends the last turns (the end of long replies) and the unfinished message to the user's
  BYOK provider, in BYOK mode only (24 tokens, one line). It is a paid
  request like the messages, and the setting says so. The model is `ghost.model`, else the preset's
  `ghostModel`, else a small fast default per provider (`google/gemini-2.5-flash-lite` on
  OpenRouter, `gpt-6-luna` on OpenAI, `claude-haiku-5-5` on Anthropic, `gemini-3.5-flash-lite` on Gemini), else the
  chat's own model (Ollama, custom URLs). `"builtin"` uses the browser's built-in model (Chrome's
  [Prompt API](https://developer.chrome.com/docs/ai/prompt-api), Gemini Nano) on the device, only
  when it reports `available`: it never starts the model download itself, and other browsers still get
  words. A function `({ text, cursor, messages, signal }) => string | null` covers anything
  else, rules without a model included (`null`: nothing now, not cached).
- A request goes out after `debounceMs` (350 ms) without typing, with the caret at the end of at least
  `minChars` characters (3 with a writer, 2 for words alone). Local words can appear before that.
  A `/` command name, an `@` mention, a running turn and IME composition pause suggestions.
  Each keystroke aborts the request in flight.
  Suggestions are cached by text, so backspacing shows one again, and typing what it says keeps the rest.
- Tab accepts it, Ctrl+→ (Cmd+→) its next word; Esc, other typing, moving the caret and leaving the
  input dismiss it. Without a suggestion, Tab does what it did, and an open menu wins. Accepted text
  is only inserted, never sent.
- A suggestion is set as text, never HTML. Network errors, rate limits (a 429 pauses `"byok"`
  for 30 s) and a missing built-in model leave local words available. Failures go to `console.debug`.

**Layout and theming.** The chat fills its element, so the page decides where it goes: a sidebar,
a drawer (`closable`), or a section of the page. It renders in a shadow root, so page CSS doesn't
leak in; restyle it with CSS custom properties on the element (`--acp-chat-bg`, `-surface`,
`-field`, `-border`, `-text`, `-muted`, `-accent`, `-accent-text`, `-link`, `-ok`, `-warn`,
`-danger`, `-code-bg`, `-user-bg`, `-font`, `-mono`, `-font-size`, `-radius`), with `::part()`
(`header`, `messages`, `composer`, `settings`, `tool-call`, `tool-app`, `markdown`, `notice`, `agent-notice`,
`compaction`, `subagent`, `session-message`, …) or the `styles` option.
Unset properties follow `prefers-color-scheme` (or `theme`). Slots take your own elements:
`header`, `empty`, `composer`, `footer` (`<button slot="header">`).

**Code highlighting** is off by default: nothing is loaded. With `highlight: true`,
[`@pierre/highlights`](https://github.com/pierrecomputer/pierre/tree/main/packages/highlights)
(WebAssembly lexers, no dependencies; install it next to `acp-web`, it is an optional peer
dependency) is loaded the first time a code block appears: its `/core` entry, a light and a dark
theme (they follow the chat's theme through CSS `light-dark()`), and that block's language, each
language on its own. About 25 KB gzip for core and themes, 2-11 KB per language. The default languages are
`DEFAULT_HIGHLIGHT_LANGS` (typescript for js/ts/jsx/tsx, python, rust, json, shellscript, html,
css, yaml, diff); `highlight: { langs: ["typescript", "toml"] }` picks others. Unknown languages
and failed loads stay plain. Without a bundler, map one more name:
`"@pierre/highlights/core": "https://cdn.jsdelivr.net/npm/@pierre/highlights@0.7.0/dist/core.js"`
(languages and themes load next to it).

A bundler can't follow imports whose names are made at run time. In a bundled app, pass the loader of
`acp-web/ui/highlight`, which names the default themes and languages (they stay chunks of their own):

```ts
import { mountAcpChat } from "acp-web/ui";
import { loadHighlights } from "acp-web/ui/highlight";

mountAcpChat(el, { highlight: { load: loadHighlights } });
// With another language:
const load = (path: string) =>
  path === "langs/toml" ? import("@pierre/highlights/langs/toml") : loadHighlights(path);
mountAcpChat(el, { highlight: { langs: ["typescript", "toml"], load } });
```

**Diffs.** A tool call's ACP `diff` content shows as the list of changed files (operation, path,
`old → new` for moves and copies) and, when the agent sends a `patch`, a unified view per file: hunks,
added and removed lines, files folded when the patch is long, highlighted when `highlight` is on.
Of the old and new text an ACP v1 agent sends, it shows the part that differs. The chat computes no
diffs itself; patch text is only ever set as text. For a richer view, pass
`renderDiff(diff, element)`, for example with [`@pierre/diffs`](https://diffs.com) (heavier: it
brings Shiki and more, so it is not a dependency here).

**Markdown and safety.** Agent output is untrusted (the page keeps API keys in `localStorage`).
Markdown is rendered by [`@pierre/words`](https://github.com/pierrecomputer/pierre/tree/main/packages/words)
(CommonMark + GFM in WebAssembly, no dependencies), loaded on first use, with its DOM renderer: it
keeps finished blocks and patches only the open end of a streaming message, with unfinished syntax
completed while streaming; updates are coalesced to one per frame. Raw HTML never becomes elements,
links keep only `http(s):`, `mailto:`, `tel:` and relative URLs and open in a new tab, and images
linked in the Markdown are not loaded (`allowRemoteImages: true` allows `https:` ones; an image URL
can carry conversation text away). Without WebAssembly SIMD (or under a CSP that blocks
WebAssembly) messages show as plain text. `@pierre/words` is a dependency of `acp-web`, but only
`acp-web/ui` imports it. In a React app, mount it in an effect:

```tsx
import { useEffect, useRef } from "react";
import { mountAcpChat } from "acp-web/ui";

export function Chat() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const chat = mountAcpChat(ref.current!, {
      title: "Assistant",
      storageKey: "my-app:chat",
      prompts: [{ name: "summarize", description: "Summarize the document", template: "Summarize the open document." }],
      resources: [{ uri: "app://document", name: "Document", mimeType: "text/markdown", read: () => getDocument() }],
    });
    return () => chat.destroy();
  }, []);
  return <div ref={ref} style={{ height: 600 }} />;
}
```

### 8. Decisions: Typed Questions to a Decision Model

A [decision model](https://openrouter.ai/docs/guides/features/decisions) answers questions about a text or data with
probabilities, in about half a second and for a few millionths of a dollar. `decide()` asks one, over the same
connection as the chat but outside of any session: nothing of it is in a conversation.

```ts
if (client.supportsDecisions) {
  const { answers } = await client.decide({
    state: "A gold rush town in a desert, abandoned for ten years",
    questions: {
      empty: { type: "noul", instructions: "Nobody lives in these houses." },
      style: {
        type: "choice",
        instructions: "The building style",
        criteria: { frontier: "wooden false fronts", harbour: "brick at the water" },
      },
      wear: { type: "score", instructions: "How worn is it?", criteria: ["new", "used", "falling apart"] },
    },
  });
  if (answers.empty.type === "noul") answers.empty.noul; // 0.98: how probable it is
  if (answers.style.type === "choice") answers.style.choice; // "frontier" | "harbour"
}
```

The answers have the names and types of the questions. Each can also be `{ type: "refusal" }`, which is not a "no".
`decide(request, { signal })` withdraws the request when `signal` aborts. In the chat the client is `chat.store?.client`.

| Connection | Who answers |
| --- | --- |
| Any client with `decisions` | whatever `DecisionProvider` / `DecisionBackend` you pass to `new AcpClient(transport, { decisions })` (or `client.setDecisions(provider)`, `AcpSessionStore`'s `clientOptions.decisions`, or `mountAcpChat`'s `decisions`) — mix and match any agent transport (Claude Code, Anthropic, Gemini, Ollama, remote HTTP) with either OpenRouter or local in-browser WebGPU models |
| BYOK agent | OpenRouter with the user's key by default (`decisions: true` for a proxy at another `baseUrl`; `decisionModel` sets the default model), or any `DecisionProvider` / `DecisionBackend` passed as `decisions` |
| `acp-web bridge` | the bridge, if `OPENROUTER_API_KEY` is in its environment: the agent (Claude Code, Codex, …) needs to know nothing of it, and the page never sees the key. Every page that may connect can spend from it: `--no-decisions` turns it off. `--decision-model <id>` sets the default model. In code nothing is read from the environment: `startAcpBridge({ decisions: { apiKey } })` (or any `DecisionProvider`) |
| an agent that offers it | the agent itself, also behind such a bridge |

#### Local in-browser decision models (`acp-web/decisions/local`)

Run Liquid AI's open-weight `d1-omni-600M` (0.41 GB `q8` / 0.24 GB `q4`, + 0.19 GB vision encoder loaded on first image) or `d1-3B` (2.2 GB `q4` / 3.8 GB `q8`) locally in the browser on WebGPU (with a WASM fallback), with no API key:

```ts
import { AcpClient, createByokTransport } from "acp-web";
import { createLocalDecisionProvider } from "acp-web/decisions/local";

const decisions = createLocalDecisionProvider({
  model: "d1-omni-600m", // or "d1-3b"
  onProgress: ({ file, progress }) => console.log(file, Math.round(progress * 100) + "%"),
  // In bundled apps (Vite, Bun, Webpack), pass static loaders for the optional peer deps:
  // loadTransformers: () => import("@huggingface/transformers"),
  // loadOnnxRuntime: () => import("onnxruntime-web/webgpu"),
});

// Mix and match with any agent transport (BYOK Anthropic, bridge Claude Code, remote HTTP, …):
const client = new AcpClient(
  createByokTransport({ provider: "anthropic", apiKey, model: "claude-sonnet-5-6" }),
  { decisions },
);
const { answers } = await client.decide({
  state: "I was charged twice this month, please refund one of them.",
  questions: {
    refund: { type: "noul", instructions: "Is the customer asking for a refund?" },
    team: { type: "choice", instructions: "Which team?", criteria: { billing: "Charges or refunds", tech: "Bugs" } },
  },
});
```

Images work out of the box through `assets` (`png`, `jpg`, `webp`) or `data:image/` `image_url` parts in `state` (remote `http(s):`/`blob:` URLs require `allowRemoteImages: true`). Supported question types are `noul` (`predicate`), `choice`, and `score`; unsupported types (`multi_choice`, `box`, `extract_*`) reject with `-32400` and `data.accepted_question_types`. To run WASM fallback and image resizing off the UI thread, drop `attachLocalDecisionWorker()` into a two-line Web Worker file and connect with `createWorkerDecisionProvider(() => new Worker(new URL("./decision.worker.ts", import.meta.url), { type: "module" }))`.

Install the optional peer dependencies alongside `acp-web`: `@huggingface/transformers` (for both models) and `onnxruntime-web` (for `d1-omni-600m`). Core `acp-web` and `acp-web/byok` stay zero-dependency.

Everything OpenRouter's endpoint does is there, and typed:

| Questions | `type` |
| --- | --- |
| Judgments | `noul` (or `predicate`), `choice`, `multi_choice`, `score`, `box` (where in the image) |
| Values from the state | `extract_text`, `extract_number`, `extract_date`, `extract_time`, `extract_datetime`, `extract_duration`; lists with `multi_extract_text`, `multi_extract_number`, `multi_extract_date` |
| Distributions | `extract_estimate` (a number or date the state doesn't tell), `extract_forecast` (one for each step) |

`assets` has images and PDFs, `reference_date` the day that dates are read by, `provider` the routing. Which of these work
depends on the model: `client.decisionModels()` lists them all with the kinds of questions each `answers` (`"judgments"`,
`"values"`), prices and `inputModalities`. The default (`DEFAULT_DECISION_MODEL`) answers judgments, about images too; for
values name one that takes them, such as `liquid/d1.2`, which answers both kinds in one request. A type that a model doesn't take is an error (`-32400`) with those it does in
`data.accepted_question_types`.

**For agents.** ACP has no decisions, so this is an extension by its rules. An agent that answers them has
`"io.github.phil65/decisions": {}` in `capabilities._meta` (v1: `agentCapabilities._meta`) and takes the request
`_io.github.phil65/decisions/create`. Parameters and result are the body and the response of OpenRouter's `POST /decisions`
(`{ model?, state, questions, … }`, `{ model, answers, usage?, … }`), passed on as they are, except that `model` may be
missing. There is no `sessionId`. `$/cancel_request` withdraws it (`-32800`). An agent that can list its models has
`{ "models": {} }` there instead and answers `_io.github.phil65/decisions/models` (`{}`) with `{ models }`.

## Subpath Exports

| Import | Environment | Contents |
| --- | --- | --- |
| `acp-web` | Browser, Worker, Node, Bun | `AcpClient`, `AcpSessionStore`, `ByokAcpAgent`, `createByokTransport`, `createHttpSseTransport`, `createWebSocketTransport`, `createMemoryTransportPair`, `wrapV1CompatTransport`, `toV1ClientCapabilities`, `MessageLog`, `redactSecrets`, `toolsFromMcpHandler`, `applyUsageUpdate`, `addUsage`, `fetchOpenRouterQuota`, `parseOpenRouterQuota`, `quotaPoolUrl`, `openRouterQuotaError`, `requestDecisions`, `fetchDecisionModels`, `createOpenRouterDecisionProvider`, `toDecisionProvider`, `isDecisionProvider`, `DEFAULT_DECISION_MODEL`, `PROTOCOL_VERSION`, ACP v2 types (incl. unstable quota status: `QuotaPool`, `QuotaStatusResponse`, `QuotaSource`, `QUOTA_EXCEEDED`, `OVERLOADED`) & `AcpError` |
| `acp-web/byok` | Browser, Worker, Node, Bun | `ByokAcpAgent`, `createByokTransport`, `toolsFromMcpHandler` |
| `acp-web/decisions/local` | Browser, Worker | `createLocalDecisionProvider`, `createWorkerDecisionProvider`, `attachLocalDecisionWorker`, `DEFAULT_LOCAL_DECISION_MODEL`, `LOCAL_DECISION_MODELS`, `ACCEPTED_LOCAL_QUESTION_TYPES` (optional `@huggingface/transformers` & `onnxruntime-web` peer dependencies; Liquid `d1-omni-600m` & `d1-3b` on WebGPU/WASM, text & images) |
| `acp-web/react` | React 18+ / Next.js | `useAcpSession` (optional `react` peer dependency) |
| `acp-web/ui` | Browser | `mountAcpChat`, `defineAcpChatElement` (`<acp-chat>`), `createPageToolServer`, `fillPromptTemplate`, `renderPagePrompt`, `readPageResource`, `createMarkdownView`, `renderDiffView`, `createLazyHighlighter`, `canUseWasm`, `safeMarkdownUrl`, `DEFAULT_PROVIDERS` (the only entry point that imports `@pierre/words`, and `@pierre/highlights` when `highlight` is on) |
| `acp-web/ui/highlight` | Browser | `loadHighlights`: loads `@pierre/highlights` in bundled apps, for `highlight: { load }` |
| `acp-web/ui/ghost` | Browser | `createGhostText` (ghost text for any textarea), `byokGhostSource`, `builtinGhostSource`, `requestByokSuggestion`, `DEFAULT_GHOST_MODELS`; loaded by `acp-web/ui` only with its `ghost` option |
| `acp-web/bridge` | Node.js 22+ / Bun | `startAcpBridge`, `parseMcpCliSpec`, `buildAgentEnv`, `claudeApiKeyWarning` (zero-dep RFC 6455 WebSocket ↔ stdio ACP bridge) |
| `acp-web/stdio` | Node.js 22+ / Bun | `createStdioTransport` (spawns a local ACP agent and speaks ACP with it over stdio) |

## Development

```bash
bun install
bun run test:all   # build + typecheck + Bun tests + Node native tests + npm pack verification
```

## License

Apache-2.0
