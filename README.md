# acp-web

**Zero-dependency browser & web [Agent Client Protocol (ACP v2)](https://agentclientprotocol.com) client, transparent ACP v1 compatibility layer, in-browser BYOK-as-ACP agent shim, and local stdio-to-WebSocket ACP bridge.**

Build your web app UI once against **ACP v2** — then let users seamlessly choose between:

1. **BYOK in the browser** (`createByokTransport`) — works on static HTML / GitHub Pages with OpenRouter, OpenAI, Anthropic, Gemini, or any OpenAI-compatible CORS API, speaking ACP v2 natively with multi-session history, SSE streaming, reasoning chunks, cancellation, and multi-step tool calling (including wiring any in-browser MCP handler like [`formcad`](https://github.com/phil65/formcad)'s `createMcpHandler()`).
2. **Remote ACP HTTP/SSE servers** (`createHttpSseTransport`) — connects directly to Streamable HTTP ACP endpoints (like Contexter `/api/acp`).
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
  (in-browser ByokAcpAgent, v2)    (POST + text/event-stream)          (ws://127.0.0.1:4174)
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

- **Zero runtime dependencies** — pure TypeScript/ESM; root entrypoint (`acp-web`) and `acp-web/byok` have zero `node:*` imports and require no `@types/node`.
- **ACP v2-first `AcpClient`** — speaks `PROTOCOL_VERSION = 2` (`initialize` with `info`/`capabilities`, `session/new`, `session/resume`, `session/prompt`, `session/cancel`, `session/list`, `session/close`, `session/set_config_option`), tracks `client.agentCapabilities`, streams v2 `session/update` notifications (`agent_message_chunk`, `agent_thought_chunk`, `tool_call_update`, `tool_call_content_chunk`, `state_update`, `plan_update`, `usage_update` (a patch: `applyUsageUpdate`), `session_info_update`, `config_option_update`), and resolves `prompt()` on the turn's `idle` `state_update` (rejecting with `AcpError` on `stopReason: "error"`). `onNotification(method, params)` sees every agent notification (e.g. `auth/status_update` or `_`-extensions).
- **Quota status (unstable ACP RFD)** — `client.quotaStatus()` (`quota/status`, gated on the agent's `capabilities.quota`), `client.quota` (the snapshot held: the last result or `quota/status_update`, in arrival order) and `onQuotaStatus(listener)`; `AcpSessionStore` fetches it after `initialize` and keeps it current as `quota`. The BYOK agent reports OpenRouter's credits, key limit, budgets and free-model requests, and turns OpenRouter's spent-limit errors into `QUOTA_EXCEEDED` (-32003).
- **Transparent ACP v1 compatibility layer** — applied automatically inside `AcpClient` for every transport (`wrapV1CompatTransport`). Real v2 agents pass straight through untouched; v1 agents (`protocolVersion: 1`, or v1-shaped servers echoing `2` with `agentInfo`/`agentCapabilities` and no `info`) are translated in place (config options, models/modes, prompt lifecycle, `tool_call` → `tool_call_update`, v1 diffs, `plan` → `plan_update`, `session/request_permission` `toolCall` → `title` + `subject`, capability flags including `quota` and `auth.status`). A v1 `usage_update` (always `used` + `size`) is a full v2 patch and passes through.
- **Spec MCP over ACP (`mcpServers` / `mcp/message`)** — pass client-side `McpHandlerLike` servers to `new AcpClient(transport, { mcpServers })`. Each gets a unique `serverId` and is automatically declared as `{ type: "acp", name, serverId }` on `session/new` and `session/resume` whenever the agent advertises `capabilities.session.mcp.acp` (or v1 `mcpCapabilities.acp`). Incoming `mcp/message` requests return `{ result }` or `{ error }` per `MessageMcpResponse`; incoming notifications are forwarded without replying.
- **Capability-gated `systemPrompt` & `_meta` passthrough** — pass `systemPrompt` (a plain string wrapped as `{ mode: "append", content: [{ type: "text", text }] }`, or a full v2 `SystemPrompt`) to `newSession()` / `resumeSession()`; it is sent only when the agent advertises `capabilities.session.systemPrompt`. Pass `_meta` directly for agent-specific options such as Claude Code's `{ claudeCode: { options: { tools: [], strictMcpConfig: true } } }`.
- **In-browser `ByokAcpAgent`** — speaks ACP v2 natively over an in-memory transport with native browser CORS adapters for **OpenRouter / OpenAI / Ollama**, **Anthropic** (`provider: "anthropic"`, using `anthropic-dangerous-direct-browser-access`), and **Google Gemini** (`provider: "gemini"`): SSE streaming, reasoning/thinking chunks, multi-step tool loops, vision attachments (automatically forwarding tool-returned PNGs to vision models), `AbortController` cancellation, `session/resume` with `replayFrom`, and optional `localStorage` persistence.
- **Model lists without provider upkeep** — the BYOK agent's Model option fills itself from the provider's `GET /models` (OpenAI's shape; OpenRouter's fields, plus the other spellings of Vercel AI Gateway, Anthropic and Gemini), with context size and prices where the list has them. `fetchModelList` / `parseModelList` / `isChatModel` are exported for your own pickers.
- **1-line MCP tool bridge** — `toolsFromMcpHandler(handler)` connects any standard MCP JSON-RPC handler directly into `ByokAcpAgent`.
- **Steer and queue (ACP prompt delivery, RFD #1261)** — `prompt(..., { delivery: "steer" | "queue", signal, onInserted })` for messages sent while the agent works, gated on the agent's advertised `capabilities.session.prompt.delivery`, with withdrawal via `$/cancel_request`; supported by the BYOK agent and surfaced in `AcpSessionStore` (`pending`, `withdraw`).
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
  model: "anthropic/claude-sonnet-4",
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
// createByokTransport({ provider: "anthropic", apiKey, model: "claude-sonnet-4-20250514" })
// createByokTransport({ provider: "gemini",    apiKey, model: "gemini-2.5-pro" })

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

```ts
createByokTransport({
  apiKey,
  model: "anthropic/claude-sonnet-4",
  availableModels: [{ id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4" }], // until the list is there
  // true: provider list, availableModels as fallback | false: availableModels only | your own source:
  // discoverModels: async ({ baseUrl, apiKey, fetch }) => [{ id: "my-model", name: "My model" }],
  discoverModels: true,
  modelFilter: (m) => !m.id.endsWith(":free"), // default: isChatModel
  modelListTtlMs: 60 * 60 * 1000,
});
```

**Effort (OpenRouter):** a model whose list entry has reasoning levels (OpenRouter's `reasoning.supported_efforts`) gets an Effort option (`configId: "effort"`, category `thought_level`): `Default` (the model's own, e.g. "Default (medium)") plus its levels from least to most. A picked level is sent as `reasoning: { effort }`, which OpenRouter maps to each upstream provider; switching to a model without that level goes back to `Default`. Other lists report reasoning in other shapes and fields, so the option is OpenRouter-only for now. OpenRouter's batch-only variants (`…:batch`, no chat endpoint) are left out of the Model option.

**Usage and cost:** a turn's `usage` carries `thoughtTokens` and `cachedReadTokens` / `cachedWriteTokens` when the API reports them (OpenAI's `completion_tokens_details` / `prompt_tokens_details`). After every model call the agent sends ACP's `usage_update`: `used` (tokens in context after the call), `size` (the model's context window, from the model list or `availableModels[].contextLength`; `null` while it is unknown) and `cost`, the session's total so far in USD, summed from OpenRouter's per-call `usage.cost`. In ACP v2 a `usage_update` is a patch (omitted keeps the last value, `null` clears it): switching to a model whose context window is unknown sends `size: null`, so a client stops showing the old window. `AcpSessionStore` folds the patches into `context` (`{ used, size, cost }`, `null` for a cleared value); `applyUsageUpdate(prev, update)` does the same for your own state.

**Quota (OpenRouter, unstable):** with OpenRouter's API the agent advertises ACP's `quota` capability and answers `quota/status` from `GET /key` and `GET /credits`, read with the user's key. A snapshot has the pools OpenRouter reports data for, amounts in USD, nothing made up:

| Pool (`poolId`) | Meters | From |
| --- | --- | --- |
| `credits` "Credits" | `balance`: `used`, `limit`, `remaining` USD | `/credits`: `total_usage`, `total_credits` (and their difference). OpenRouter documents it as needing a management key; when it is refused, the pool is left out |
| one per budget scope: `key_limit` "API key limit", `member`, `api_key`, `workspace`, `workspace_default_member`, `workspace_default_key` | one per reset interval (`daily` / `weekly` / `monthly`, `total` for a lifetime budget): `used`, `limit`, `remaining` USD, `window`, `resetsAt` | `/key`: `budgets[]` (`spend_usd`, `limit_usd`, `remaining_usd`, `reset_interval`, `resets_at`), in enforcement order; a key `limit` without its budget entry from `limit` / `limit_remaining` / `limit_reset` |
| `free_models` "Free model requests" | `daily`: `used`, `limit`, `remaining` requests, resets at 00:00 UTC | `/key`: `free_model_daily_requests` |

A meter at or below zero remaining is `exceeded` and its pool `exhausted`; otherwise pools are `available` and closeness to a limit is left to the client. Once the client has asked for a snapshot, the agent reads the quota again after every turn and sends `quota/status_update` only when it changed. A model request refused with OpenRouter's `402` / `403` for a spent key limit, budget or balance (`error.metadata.limit_source`) ends the turn with `QUOTA_EXCEEDED` (`data`: `poolId`, `meterId`, `resetsAt`), after a snapshot showing it; rate limits (`429`) and the in-flight budget stay ordinary errors. Other providers have no quota endpoint for an API key: no `quota` capability. `quota: false` turns it off, `quota: async ({ baseUrl, apiKey, fetch }) => pools` brings your own source; `fetchOpenRouterQuota` / `parseOpenRouterQuota` are exported.

### 2. Wire an In-Browser MCP Handler to BYOK or an External Agent (MCP over ACP)

**With `ByokAcpAgent`** (runs tools directly in the browser loop, attaching returned PNGs for vision models):

```ts
import { createMcpHandler } from "formcad/mcp";
import { AcpClient, createByokTransport } from "acp-web";

const transport = createByokTransport({
  apiKey: userOpenRouterKey,
  model: "anthropic/claude-sonnet-4",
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

### 3. Connect to a Remote Streamable HTTP/SSE ACP Server

```ts
import { AcpClient, createHttpSseTransport } from "acp-web";

const client = new AcpClient(
  createHttpSseTransport("https://contexter.net/api/acp", {
    headers: { "X-API-Key": apiKey },
  }),
);

await client.initialize();
const { sessionId } = await client.newSession();
const turn = await client.prompt(sessionId, "Summarize my open project notes.");
```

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

The agent runs in the bridge's working directory (the folder you start it in, or `--cwd <dir>`).
`GET /health` reports it as `cwd`, so a web page, which can't know paths on your machine, can use it
as the ACP session `cwd`.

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

### 5. React Hook (`acp-web/react`) & Headless `AcpSessionStore`

```tsx
import { createByokTransport } from "acp-web";
import { useAcpSession } from "acp-web/react";

export function ChatPanel({ apiKey }: { apiKey: string }) {
  const { messages, pending, status, send, withdraw, cancel, setModel } = useAcpSession({
    resetKey: apiKey,
    createTransport: () =>
      createByokTransport({ provider: "anthropic", apiKey, model: "claude-sonnet-4-20250514" }),
  });
  // Render messages (text, thoughts, toolCalls, images) and call send("...")!
}
```

`AcpSessionStore` / `useAcpSession` also hold the agent's quota snapshot as `quota` (`null` without
the `quota` capability; fetched after `initialize`, replaced by each `quota/status_update`;
`refreshQuota()` asks again, e.g. when a quota panel opens).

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

## Subpath Exports

| Import | Environment | Contents |
| --- | --- | --- |
| `acp-web` | Browser, Worker, Node, Bun | `AcpClient`, `AcpSessionStore`, `ByokAcpAgent`, `createByokTransport`, `createHttpSseTransport`, `createWebSocketTransport`, `createMemoryTransportPair`, `wrapV1CompatTransport`, `toolsFromMcpHandler`, `applyUsageUpdate`, `fetchOpenRouterQuota`, `parseOpenRouterQuota`, `openRouterQuotaError`, `PROTOCOL_VERSION`, ACP v2 types (incl. unstable quota status: `QuotaPool`, `QuotaStatusResponse`, `QuotaSource`, `QUOTA_EXCEEDED`, `OVERLOADED`) & `AcpError` |
| `acp-web/byok` | Browser, Worker, Node, Bun | `ByokAcpAgent`, `createByokTransport`, `toolsFromMcpHandler` |
| `acp-web/react` | React 18+ / Next.js | `useAcpSession` (optional `react` peer dependency) |
| `acp-web/bridge` | Node.js 20+ / Bun | `startAcpBridge`, `parseMcpCliSpec`, `buildAgentEnv`, `claudeApiKeyWarning` (zero-dep RFC 6455 WebSocket ↔ stdio ACP bridge) |
| `acp-web/stdio` | Node.js 20+ / Bun | `createStdioTransport` (spawns a local ACP agent and speaks ACP with it over stdio) |

## Development

```bash
bun install
bun run test:all   # build + typecheck + Bun tests + Node native tests + npm pack verification
```

## License

Apache-2.0
