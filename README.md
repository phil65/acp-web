# acp-web

**Zero-dependency browser & web [Agent Client Protocol (ACP)](https://agentclientprotocol.com) client, in-browser BYOK-as-ACP agent shim, and local stdio-to-WebSocket ACP bridge.**

Build your web app UI once against **one protocol (ACP)** — then let users seamlessly choose between:

1. **BYOK in the browser** (`createByokTransport`) — works on static HTML / GitHub Pages with OpenRouter, OpenAI, or any OpenAI-compatible CORS API, managing multi-session history, SSE streaming, reasoning chunks, cancellation, and multi-step tool calling (including wiring any in-browser MCP handler like [`formcad`](https://github.com/phil65/formcad)'s `createMcpHandler()`).
2. **Remote ACP HTTP/SSE servers** (`createHttpSseTransport`) — connects directly to Streamable HTTP ACP endpoints (like Contexter `/api/acp`).
3. **Local stdio ACP agents** (`createWebSocketTransport` + `npx acp-web bridge`) — connects even a static HTTPS site to local agents (`claude-agent-acp`, `codex`, `gemini`, etc.) over loopback WebSocket with Origin validation.

```text
                       ┌─────────────────────────────────────────────┐
                       │         Your Web App / Static Site          │
                       │               new AcpClient()               │
                       └───────┬──────────────┬──────────────┬───────┘
                               │              │              │
         ┌─────────────────────┘              │              └──────────────────────┐
         ▼                                    ▼                                     ▼
  createByokTransport()            createHttpSseTransport()            createWebSocketTransport()
  (in-browser ByokAcpAgent)        (POST + text/event-stream)          (ws://127.0.0.1:4174)
         │                                    │                                     │
         ▼                                    ▼                                     ▼
  OpenRouter / OpenAI /            Remote ACP Server                   npx acp-web bridge
  local Ollama (CORS)              (e.g. /api/acp)                     (zero-dep RFC 6455 WS)
         │                                                                          │
         ▼                                                                          ▼
  Browser tools & MCP handlers                                         Local stdio ACP agent
  (toolsFromMcpHandler)                                                (claude-agent-acp, etc.)
```

## Features

- **Zero runtime dependencies** — pure TypeScript/ESM; root entrypoint (`acp-web`) and `acp-web/byok` have zero `node:*` imports (~42 KB unminified browser bundle).
- **Unified `AcpClient`** — standard ACP JSON-RPC 2.0 (`initialize`, `session/new`, `session/prompt`, `session/cancel`, `session/list`, `session/close`, `session/set_config_option`), live `session/update` streaming (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `state_update`, `usage_update`, `session_info_update`, `config_option_update`), `session/request_permission`, and client-side `mcp/message` (MCP-over-ACP).
- **In-browser `ByokAcpAgent`** — speaks real ACP over an in-memory transport with native browser CORS adapters for **OpenRouter / OpenAI / Ollama**, **Anthropic** (`provider: "anthropic"`, using `anthropic-dangerous-direct-browser-access`), and **Google Gemini** (`provider: "gemini"`): SSE streaming, reasoning/thinking chunks, multi-step tool loops, vision attachments (automatically forwarding tool-returned PNGs to vision models!), `AbortController` cancellation, and optional `localStorage` session persistence.
- **1-line MCP tool bridge** — `toolsFromMcpHandler(handler)` connects any standard MCP JSON-RPC handler directly into `ByokAcpAgent`.
- **Headless session store & React hook** — framework-agnostic `AcpSessionStore` (`subscribe` / `getSnapshot`) plus `useAcpSession` from `acp-web/react` (optional React ≥ 18 peer dependency).
- **Zero-dep stdio-to-WebSocket CLI bridge** — `acp-web bridge --agent <cmd> --mcp "npx formcad mcp"` implemented directly over `node:http` + `node:crypto` with RFC 6455 framing, automatic MCP server injection into `session/new` / `session/load` / `session/resume` / `session/fork`, `/health` endpoint, and explicit `Origin` allow-listing.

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
    if (update.sessionUpdate === "tool_call") {
      showToolBadge(update.title, update.status);
    }
  },
});

console.log(turn.text, turn.usage);
```

### 2. Wire any in-browser MCP Handler (e.g. FormCAD) in 1 Line

`ByokAcpAgent` accepts any `McpHandlerLike` (`{ handleRequest(jsonRpcReq) }`). Tool-returned `image/png` blocks are both streamed to your UI (`tool_call_update` / `turn.images`) AND attached as vision `image_url` inputs on the next model step so vision models can visually inspect renders!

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

### 4. Connect to a Local Stdio ACP Agent (with optional `--mcp` injection)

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

Then connect with the **exact same `AcpClient`**:

```ts
import {
  AcpClient,
  approveAllPermissions,
  createWebSocketTransport,
  rejectAllPermissions,
} from "acp-web";

const client = new AcpClient(createWebSocketTransport("ws://127.0.0.1:4174"), {
  // Ask the user before the agent runs commands or edits files (see "Permissions" below).
  onPermissionRequest: async (params) => {
    const title = (params.toolCall as { title?: string } | undefined)?.title ?? "an action";
    return confirm(`Allow the agent to run: ${title}?`)
      ? approveAllPermissions(params)
      : rejectAllPermissions(params);
  },
});
await client.initialize();
const { sessionId } = await client.newSession();
const turn = await client.prompt(sessionId, "Inspect the current workspace.");
```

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

#### Permissions

Before a local agent runs a shell command or edits a file it sends `session/request_permission`.
`AcpClient` answers it with `onPermissionRequest`; **without a handler every request is rejected**,
so a page connected to the bridge cannot make the agent act without someone agreeing. Ask the
user (as above), or pass `onPermissionRequest: approveAllPermissions` to auto-approve explicitly,
only where the agent may act unattended. The in-browser BYOK agent never requests permissions.

### 5. React Hook (`acp-web/react`) & Headless `AcpSessionStore`

```tsx
import { createByokTransport } from "acp-web";
import { useAcpSession } from "acp-web/react";

export function ChatPanel({ apiKey }: { apiKey: string }) {
  const { messages, status, send, cancel, setModel } = useAcpSession({
    resetKey: apiKey,
    createTransport: () =>
      createByokTransport({ provider: "anthropic", apiKey, model: "claude-sonnet-4-20250514" }),
  });
  // Render messages (text, thoughts, toolCalls, images) and call send("...")!
}
```

## Subpath Exports

| Import | Environment | Contents |
| --- | --- | --- |
| `acp-web` | Browser, Worker, Node, Bun | `AcpClient`, `AcpSessionStore`, `ByokAcpAgent`, `createByokTransport`, `createHttpSseTransport`, `createWebSocketTransport`, `createMemoryTransportPair`, `toolsFromMcpHandler`, ACP types & `AcpError` |
| `acp-web/byok` | Browser, Worker, Node, Bun | `ByokAcpAgent`, `createByokTransport`, `toolsFromMcpHandler` |
| `acp-web/react` | React 18+ / Next.js | `useAcpSession` (optional `react` peer dependency) |
| `acp-web/bridge` | Node.js 20+ / Bun | `startAcpBridge`, `parseMcpCliSpec` (zero-dep RFC 6455 WebSocket ↔ stdio ACP bridge) |

## Development

```bash
bun install
bun run test:all   # build + typecheck + Bun tests + Node native tests + npm pack verification
```

## License

Apache-2.0
