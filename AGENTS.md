# AGENTS.md

Browser-first ACP (Agent Client Protocol) v2 client, a v1 compatibility layer, an in-browser agent
for the user's own API key (BYOK), a local stdio-to-WebSocket bridge and an optional chat UI.
Usage: `README.md`; ideas not built yet: `docs/roadmap.md`.

## Commands

```bash
bun install
bun run test:all         # format check, lint, build, type check, Bun tests, Node smoke test, npm pack test (what CI runs)
bun run fmt              # bun fmt; typecheck is bun check; bun build --dts writes dist/ (one file per entry plus chunks)
bun test test/ui.test.ts # one file
```

## Layout

- `src/protocol.ts`: hand-written ACP v2 wire types. `src/client.ts`: `AcpClient`.
- `src/v1-compat.ts`: translates v1 agents to v2 at the transport, so the rest only knows v2.
- `src/byok-agent.ts`, `src/models.ts`, `src/quota.ts`: the in-browser agent.
- `src/decisions.ts`: questions to decision models, an extension of ACP of our own (`client.decide`); `DecisionProvider` lets callers mix and match OpenRouter (`createOpenRouterDecisionProvider`), local WebGPU models (`src/local-decisions.ts`, subpath `acp-web/decisions/local`), or any custom backend independently of the agent transport.
- `src/transports.ts` (browser), `src/stdio.ts`, `src/bridge.ts`, `src/cli.ts` (Node only).
- `src/session-store.ts`: UI state without a framework; `src/transcript.ts` folds the updates of one session (its own or a subagent's) into messages; `src/react.ts` is a thin hook over it.
- `src/message-log.ts`: `MessageLog`, the raw messages of a transport; `src/ui/log.ts` shows it (the chat's `debug` option).
- `src/ui/`: the drop-in chat (`acp-web/ui`). MCP Apps: `mcp-apps.ts` stands between the agent and the servers in the page (which calls have a page), `mcp-app-frame.ts` shows it (sandbox, CSP, the host's side of the protocol).

## Rules

- The root entry and `acp-web/byok` run in browsers and workers: no `node:*` imports, no runtime
  dependencies. Only `acp-web/ui` may import `@pierre/words`, and it loads on first use. Ghost text
  stays a lazy chunk, and so does the frame of MCP Apps. `test/pack-smoke.mjs` checks the browser bundles.
- Relative imports end in `.js`. Bun builds `dist/` (`bun build --dts`): one file per entry of `exports` plus shared chunks, so
  a new entry also goes into the `build` script. What needs `node:*` stays in the chunks of `bridge`, `stdio` and `cli`.
- New protocol features are v2 first and gated on the capability the agent advertises. What a v1
  agent needs goes into `v1-compat.ts`, not into the client.
- Agent output is untrusted: no raw HTML, safe link schemes only, no remote images by default
  (`src/ui/markdown.ts`). The HTML of a tool's page runs only in the two nested frames of `src/ui/mcp-app-frame.ts`,
  never with `allow-same-origin`; one frame is not enough (it could navigate itself anywhere).
- The UI stays a small helper chat built on ACP and MCP standards; bigger client features belong in
  the apps that use it (formcad's playground, repodeck, contexter).
- A new subpath needs its `exports` entry in `package.json` and a line in the README's table.

## Releases

The version is in `package.json` and `src/version.ts` (a test compares them). A pushed tag `vX.Y.Z`
publishes to npm through Trusted Publishing.

## Specs

| Spec | URL | Targets | Code | Update check |
|---|---|---|---|---|
| Agent Client Protocol v2 | https://agentclientprotocol.com | `PROTOCOL_VERSION = 2`, schema release in `.repodeck.toml`, plus from v2.0.0-beta.7 / v1.38.0 the quota pool `url` (not session rewind), and token usage (`token_usage`, `cumulativeUsage`: upstream #3129, merged but in no schema release yet); v1 through the adapter (its `clientCapabilities` as in the v1 unstable schema of the `@agentclientprotocol/sdk` in `.repodeck.toml`) | `src/protocol.ts`, `src/client.ts`, `src/v1-compat.ts` | https://github.com/agentclientprotocol/agent-client-protocol/releases |
| ACP session notices, session compaction (RFDs, completed) | https://agentclientprotocol.com/rfds/session-notices, https://agentclientprotocol.com/rfds/session-compaction | as in the schema release in `.repodeck.toml`: `notice`, `compaction_update` (in v2 `status` is a patch field), `compaction_summary_chunk`; v1's `session.notices` and `session.compaction` always named | `src/protocol.ts`, `src/session-store.ts`, `src/v1-compat.ts`, `src/ui/chat.ts` | the RFDs' revision histories |
| ACP subagents (RFD, completed) | https://agentclientprotocol.com/protocol/v2/subagents | as in the schema release in `.repodeck.toml`: `subagent_update`, `session_message`, `session_message_chunk`, `session` tool content; v1's `subagents` always named. `additionalDirectories` is typed but not kept | `src/protocol.ts`, `src/session-store.ts`, `src/transcript.ts`, `src/v1-compat.ts`, `src/ui/chat.ts` | the RFD's revision history |
| Claude Agent ACP adapter | https://github.com/agentclientprotocol/claude-agent-acp | the version in `.repodeck.toml`: what it sends as notices (hook messages, "Stop says: …") and for a compaction, and its `_meta.claudeCode` options | `src/session-store.ts`, `src/ui/chat.ts` | its releases |
| ACP Streamable HTTP transport (RFD) | https://agentclientprotocol.com/rfds/streamable-http-websocket-transport | the commit in `.repodeck.toml` (connection + session `GET` streams, 202 POSTs, `DELETE`; no `Last-Event-ID` yet), as that `@agentclientprotocol/sdk`'s `AcpServer` speaks it; WebSocket upgrade not implemented | `src/transports.ts` (`createHttpSseTransport`) | the RFD's revision history; the SDK's `experimental/http-client` |
| agentpool voice calls (ACP extension) | https://phil65.github.io/agentpool/advanced/acp-integration/ ("Voice Calls") | `_agentpool/realtime/*` with the `webrtc` transport | `src/ui/voice.ts` | agentpool's `docs/advanced/acp-integration.md` |
| Decisions (ACP extension of our own; OpenRouter's API is the payload) | https://openrouter.ai/docs/guides/features/decisions | `_io.github.phil65/decisions/create` = `POST /decisions`, passed on unchecked, so new question types only need their types here; `…/models` = its two model lists | `src/decisions.ts` | https://openrouter.ai/docs/api/api-reference/decisions/submit-a-decisions-request.md |
| MCP Apps (SEP-1865) | https://github.com/modelcontextprotocol/ext-apps/tree/main/specification | the stable version in `PROTOCOL_VERSION` of `mcp-app-frame.ts`, servers in the page only. Left out and where we differ: `docs/roadmap.md` | `src/ui/mcp-apps.ts`, `src/ui/mcp-app-frame.ts`, `src/ui/page-tools.ts` | the versions in its README |
| ACP prompt delivery (unstable RFD) | https://github.com/agentclientprotocol/agent-client-protocol/pull/1261 | steer / queue, `$/cancel_request` | `src/client.ts`, `src/session-store.ts`, `src/byok-agent.ts` | the pull request |
