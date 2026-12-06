import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { resolve } from "node:path";
import {
  AcpClient,
  AcpError,
  approveAllPermissions,
  rejectAllPermissions,
  AcpSessionStore,
  ByokAcpAgent,
  createByokTransport,
  createHttpSseTransport,
  createMemoryTransportPair,
  createWebSocketTransport,
  toolsFromMcpHandler,
  type FetchLike,
  type McpHandlerLike,
  type SessionUpdate,
} from "../src/index.js";
import { buildAgentEnv, claudeApiKeyWarning, parseMcpCliSpec, startAcpBridge } from "../src/bridge.js";
import { VERSION } from "../src/version.js";

function makeSseResponse(chunks: (object | "[DONE]")[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        const payload = c === "[DONE]" ? "[DONE]" : JSON.stringify(c);
        controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("ByokAcpAgent + AcpClient", () => {
  test("streams reasoning, assistant text, usage, and retains multi-turn history", async () => {
    const seenBodies: Record<string, unknown>[] = [];
    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(body);
      const turn = seenBodies.length;
      if (turn === 1) {
        return makeSseResponse([
          { choices: [{ delta: { reasoning: "Thinking about CAD..." } }] },
          { choices: [{ delta: { content: "Hello " } }] },
          { choices: [{ delta: { content: "from BYOK!" }, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } },
          "[DONE]",
        ]);
      }
      return makeSseResponse([
        { choices: [{ delta: { content: "Second turn remembers turn 1." }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 } },
        "[DONE]",
      ]);
    };

    const transport = createByokTransport({
      apiKey: "test-key",
      model: "anthropic/claude-sonnet-4",
      systemPrompt: "You are a CAD assistant.",
      availableModels: [
        { id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4" },
        { id: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      ],
      fetch: mockFetch,
    });

    using client = new AcpClient(transport);
    const init = await client.initialize();
    expect(init.agentInfo?.name).toBe("acp-web-byok");

    const session = await client.newSession();
    expect(session.sessionId.startsWith("byok_")).toBe(true);
    expect(session.models?.currentModelId).toBe("anthropic/claude-sonnet-4");

    const updates: SessionUpdate[] = [];
    const r1 = await client.prompt(session.sessionId, "Design a bracket", {
      onUpdate: (u) => updates.push(u),
    });

    expect(r1.stopReason).toBe("end_turn");
    expect(r1.thoughts).toBe("Thinking about CAD...");
    expect(r1.text).toBe("Hello from BYOK!");
    expect(r1.usage).toEqual({ inputTokens: 12, outputTokens: 5, totalTokens: 17 });
    expect(updates.some((u) => u.sessionUpdate === "session_info_update")).toBe(true);

    // Switch model via ACP config option and run second turn
    await client.setConfigOption(session.sessionId, "model", "google/gemini-2.5-pro");
    const r2 = await client.prompt(session.sessionId, "Add 4 mounting holes");
    expect(r2.text).toBe("Second turn remembers turn 1.");

    expect(seenBodies.length).toBe(2);
    expect(seenBodies[1]!.model).toBe("google/gemini-2.5-pro");
    const msgs = seenBodies[1]!.messages as { role: string; content: string }[];
    expect(msgs.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(msgs[2]!.content).toBe("Hello from BYOK!");

    const list = await client.listSessions();
    expect(list.sessions.length).toBe(1);
    expect(list.sessions[0]!.title).toBe("Design a bracket");

    await client.closeSession(session.sessionId);
    const listAfter = await client.listSessions();
    expect(listAfter.sessions.length).toBe(0);
  });

  test("executes multi-step MCP tools (toolsFromMcpHandler) and feeds returned PNGs back to vision model", async () => {
    const fakePngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const mcpCalls: unknown[] = [];

    const mockFormcadMcp: McpHandlerLike = {
      async handleRequest(req) {
        if (req.method === "tools/list") {
          return {
            jsonrpc: "2.0",
            id: req.id ?? null,
            result: {
              tools: [
                {
                  name: "render_preview",
                  description: "Render a 3D CAD part to PNG",
                  inputSchema: {
                    type: "object",
                    properties: { part: { type: "string" } },
                    required: ["part"],
                  },
                },
              ],
            },
          };
        }
        if (req.method === "tools/call") {
          mcpCalls.push(req.params);
          return {
            jsonrpc: "2.0",
            id: req.id ?? null,
            result: {
              content: [
                { type: "text", text: '{"faces":6,"volume":12000}' },
                { type: "image", data: fakePngBase64, mimeType: "image/png" },
              ],
            },
          };
        }
        return null;
      },
    };

    const requests: Record<string, unknown>[] = [];
    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push(body);

      if (requests.length === 1) {
        // Step 1: stream a tool call in fragments
        return makeSseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_cad_1", type: "function", function: { name: "render_", arguments: '{"pa' } },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, function: { name: "preview", arguments: 'rt":"flange"}' } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
          "[DONE]",
        ]);
      }

      // Step 2: model sees the tool result + attached PNG image and finishes
      return makeSseResponse([
        { choices: [{ delta: { content: "The flange looks clean with 6 faces." }, finish_reason: "stop" }] },
        "[DONE]",
      ]);
    };

    // Also verify standalone toolsFromMcpHandler helper
    const standalone = await toolsFromMcpHandler(mockFormcadMcp);
    expect(standalone.length).toBe(1);
    expect(standalone[0]!.name).toBe("render_preview");

    const transport = createByokTransport({
      apiKey: "test-key",
      model: "openai/gpt-4.1",
      mcpHandlers: [mockFormcadMcp],
      fetch: mockFetch,
    });

    using client = new AcpClient(transport);
    await client.initialize();
    const { sessionId } = await client.newSession();
    const turn = await client.prompt(sessionId, "Render the flange and check it visually.");

    expect(turn.stopReason).toBe("end_turn");
    expect(turn.text).toBe("The flange looks clean with 6 faces.");
    expect(turn.toolCalls.length).toBe(1);
    expect(turn.toolCalls[0]!.title).toBe("render_preview");
    expect(turn.toolCalls[0]!.status).toBe("completed");
    expect(turn.images.length).toBe(1);
    expect(turn.images[0]!.mimeType).toBe("image/png");
    expect(mcpCalls).toEqual([{ name: "render_preview", arguments: { part: "flange" } }]);

    // Verify step 2 included the PNG image_url attachment for vision inspection
    expect(requests.length).toBe(2);
    const step2Msgs = requests[1]!.messages as { role: string; content: unknown }[];
    const visionMsg = step2Msgs[step2Msgs.length - 1]!;
    expect(visionMsg.role).toBe("user");
    expect(Array.isArray(visionMsg.content)).toBe(true);
    const parts = visionMsg.content as { type: string; image_url?: { url: string } }[];
    expect(parts.some((p) => p.type === "image_url" && p.image_url?.url.startsWith("data:image/png;base64,"))).toBe(
      true,
    );
  });

  test("supports session/cancel aborting an in-flight turn", async () => {
    const mockFetch: FetchLike = (_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
        });
      });
    };

    const transport = createByokTransport({
      apiKey: "test-key",
      model: "openai/gpt-4.1",
      fetch: mockFetch,
    });

    using client = new AcpClient(transport);
    await client.initialize();
    const { sessionId } = await client.newSession();

    const promptPromise = client.prompt(sessionId, "Slow request");
    await new Promise((r) => setTimeout(r, 15));
    await client.cancel(sessionId);

    const res = await promptPromise;
    expect(res.stopReason).toBe("cancelled");
  });

  test("persists and restores sessions via storage adapter", async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const mockFetch: FetchLike = async () =>
      makeSseResponse([
        { choices: [{ delta: { content: "Saved answer" }, finish_reason: "stop" }] },
        "[DONE]",
      ]);

    const t1 = createByokTransport({ apiKey: "k", model: "m1", storage, fetch: mockFetch });
    const c1 = new AcpClient(t1);
    const { sessionId } = await c1.newSession();
    await c1.prompt(sessionId, "Remember me");
    c1.dispose();

    // New agent instance with same storage restores the session
    const t2 = createByokTransport({ apiKey: "k", model: "m1", storage, fetch: mockFetch });
    const c2 = new AcpClient(t2);
    const listed = await c2.listSessions();
    expect(listed.sessions.map((s) => s.sessionId)).toContain(sessionId);
    expect(t2.agent.getSessionHistory(sessionId).length).toBe(2);
    c2.dispose();
  });
});

describe("AcpClient server-to-client requests", () => {
  test("handles session/request_permission and client-side mcp/message (MCP-over-ACP)", async () => {
    const [clientTransport, agentTransport] = createMemoryTransportPair();

    const clientMcp: McpHandlerLike = {
      async handleRequest(req) {
        return {
          jsonrpc: "2.0",
          id: req.id ?? null,
          result: { echoedMethod: req.method },
        };
      },
    };

    const responses: unknown[] = [];
    agentTransport.onMessage((msg) => {
      if ("id" in msg && !("method" in msg)) {
        responses.push(msg);
      }
    });

    using _client = new AcpClient(clientTransport, {
      mcpHandlers: { localCad: clientMcp },
    });

    await agentTransport.send({
      jsonrpc: "2.0",
      id: 10,
      method: "session/request_permission",
      params: {
        options: [
          { optionId: "deny", kind: "reject_once" },
          { optionId: "ok", kind: "allow_once" },
        ],
      },
    });

    await agentTransport.send({
      jsonrpc: "2.0",
      id: 11,
      method: "mcp/message",
      params: {
        serverId: "localCad",
        message: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(responses).toEqual([
      // No onPermissionRequest handler: the default rejects.
      { jsonrpc: "2.0", id: 10, result: { outcome: { outcome: "selected", optionId: "deny" } } },
      {
        jsonrpc: "2.0",
        id: 11,
        result: { jsonrpc: "2.0", id: 1, result: { echoedMethod: "tools/list" } },
      },
    ]);
  });
});

describe("createHttpSseTransport", () => {
  test("communicates with a Streamable HTTP/SSE ACP server", async () => {
    let seenAuth = "";
    let seenSessionHeader = "";

    const server = createServer(async (req, res) => {
      seenAuth = String(req.headers["x-api-key"] ?? "");
      if (req.headers["acp-session-id"]) {
        seenSessionHeader = String(req.headers["acp-session-id"]);
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
      };

      if (body.method === "initialize") {
        res.writeHead(200, {
          "content-type": "application/json",
          "acp-session-id": "srv_sess_42",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: 1, agentInfo: { name: "remote-http-acp", version: "1.0.0" } },
          }),
        );
        return;
      }

      if (body.method === "session/prompt") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const sid = String(body.params?.sessionId ?? "s1");
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Remote " } },
            },
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SSE OK!" } },
            },
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { stopReason: "end_turn" },
          })}\n\n`,
        );
        res.end();
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    try {
      const transport = createHttpSseTransport(`http://127.0.0.1:${port}/api/acp`, {
        headers: { "x-api-key": "ctx_secret" },
      });
      using client = new AcpClient(transport);

      const init = await client.initialize();
      expect(init.agentInfo?.name).toBe("remote-http-acp");
      expect(seenAuth).toBe("ctx_secret");

      const turn = await client.prompt("s1", "Ping remote server");
      expect(turn.text).toBe("Remote SSE OK!");
      expect(turn.stopReason).toBe("end_turn");
      expect(seenSessionHeader).toBe("srv_sess_42");

      // Verify HTTP error maps cleanly to AcpError
      await expect(client.request("unknown/method")).rejects.toBeInstanceOf(AcpError);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("startAcpBridge + createWebSocketTransport", () => {
  test("bridges a local stdio ACP subprocess over RFC 6455 WebSocket including >126-byte frames", async () => {
    const fixturePath = resolve(import.meta.dir, "fixtures/mock-stdio-agent.mjs");
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: [fixturePath],
      port: 0,
      allowOrigins: ["https://phil65.github.io"],
    });

    try {
      // Check health endpoint with allowed origin
      const healthRes = await fetch(`http://${bridge.host}:${bridge.port}/health`, {
        headers: { Origin: "https://phil65.github.io" },
      });
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("access-control-allow-origin")).toBe("https://phil65.github.io");
      const healthJson = (await healthRes.json()) as { ok: boolean };
      expect(healthJson.ok).toBe(true);

      // Connect via standard WebSocket transport
      const transport = createWebSocketTransport(bridge.url);
      using client = new AcpClient(transport);

      const init = await client.initialize();
      expect(init.agentInfo?.name).toBe("mock-stdio-acp");

      const { sessionId } = await client.newSession();
      expect(sessionId).toBe("stdio_sess_1");

      // Send >250 byte prompt to exercise RFC 6455 16-bit extended payload length framing!
      const longText = "parametric-flange-".repeat(20);
      const turn = await client.prompt(sessionId, longText);
      expect(turn.stopReason).toBe("end_turn");
      expect(turn.thoughts).toBe("Checking request...");
      expect(turn.text).toBe(`echo: ${longText}`);

      // Verify disallowed Origin is rejected on upgrade (HTTP 403)
      const net = await import("node:net");
      const upgradeStatus = await new Promise<string>((resolveStatus, rejectStatus) => {
        const sock = net.createConnection({ host: bridge.host, port: bridge.port }, () => {
          sock.write(
            [
              "GET / HTTP/1.1",
              `Host: ${bridge.host}:${bridge.port}`,
              "Upgrade: websocket",
              "Connection: Upgrade",
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
              "Sec-WebSocket-Version: 13",
              "Origin: https://evil.example.com",
              "",
              "",
            ].join("\r\n"),
          );
        });
        let raw = "";
        sock.on("data", (d) => {
          raw += d.toString("utf8");
        });
        sock.on("end", () => resolveStatus(raw.split("\r\n")[0] ?? ""));
        sock.on("close", () => resolveStatus(raw.split("\r\n")[0] ?? ""));
        sock.on("error", rejectStatus);
      });
      expect(upgradeStatus).toContain("403");
    } finally {
      await bridge.close();
    }
  });

  test("injects --mcp servers into session/new and reports them in /health", async () => {
    const parsed1 = parseMcpCliSpec("npx formcad mcp");
    expect(parsed1).toEqual({ name: "formcad", command: "npx", args: ["formcad", "mcp"] });
    const parsed2 = parseMcpCliSpec("my-cad=bunx formcad mcp");
    expect(parsed2).toEqual({ name: "my-cad", command: "bunx", args: ["formcad", "mcp"] });

    const fixturePath = resolve(import.meta.dir, "fixtures/mock-stdio-agent.mjs");
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: [fixturePath],
      mcpServers: [parsed1],
      port: 0,
    });
    try {
      const health = (await fetch(`http://${bridge.host}:${bridge.port}/health`).then((r) =>
        r.json(),
      )) as { ok: boolean; mcpServers: string[] };
      expect(health.mcpServers).toEqual(["formcad"]);

      using client = new AcpClient(createWebSocketTransport(bridge.url));
      await client.initialize();
      const sess = (await client.newSession()) as {
        sessionId: string;
        receivedMcpServers?: { name: string; command: string; args: string[] }[];
      };
      expect(sess.receivedMcpServers?.[0]?.name).toBe("formcad");
      expect(sess.receivedMcpServers?.[0]?.command).toBe("npx");
      expect(sess.receivedMcpServers?.[0]?.args).toEqual(["formcad", "mcp"]);

      // Loaded sessions get the injected MCP servers too.
      const loaded = await client.request<{ receivedMcpServers?: { name: string }[] }>("session/load", {
        sessionId: sess.sessionId,
        cwd: "/",
        mcpServers: [],
      });
      expect(loaded.receivedMcpServers?.map((s) => s.name)).toEqual(["formcad"]);
    } finally {
      await bridge.close();
    }
  });
});

describe("Native Anthropic & Gemini CORS providers", () => {
  test("provider: 'anthropic' sends browser CORS headers, streams thinking + tool_use + tool_result + image", async () => {
    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const mockFetch: FetchLike = async (url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), headers, body });

      if (calls.length === 1) {
        return makeSseResponse([
          { type: "message_start", message: { usage: { input_tokens: 40 } } },
          { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Planning tool..." } },
          { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "ping_cad", input: {} } },
          { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"part":"gear"}' } },
          { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 15 } },
        ]);
      }
      return makeSseResponse([
        { type: "message_start", message: { usage: { input_tokens: 80 } } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Anthropic native " } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "works!" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
      ]);
    };

    const transport = createByokTransport({
      provider: "anthropic",
      apiKey: "sk-ant-test",
      model: "claude-sonnet-4-20250514",
      systemPrompt: "Be concise.",
      tools: [
        {
          name: "ping_cad",
          description: "Ping CAD",
          inputSchema: { type: "object", properties: { part: { type: "string" } } },
          async execute(args) {
            return {
              content: [
                { type: "text", text: `built ${String(args.part)}` },
                { type: "image", data: "AAAA", mimeType: "image/png" },
              ],
            };
          },
        },
      ],
      fetch: mockFetch,
    });

    using client = new AcpClient(transport);
    await client.initialize();
    const { sessionId } = await client.newSession();
    const turn = await client.prompt(sessionId, "Make a gear");

    expect(turn.text).toBe("Anthropic native works!");
    expect(turn.thoughts).toBe("Planning tool...");
    expect(turn.usage).toEqual({ inputTokens: 120, outputTokens: 25, totalTokens: 145 });
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]!.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    expect(calls[0]!.headers["x-api-key"]).toBe("sk-ant-test");
    expect(calls[0]!.body.system).toBe("Be concise.");
    // Verify step 2 forwarded tool_result AND base64 image block to Anthropic
    const step2Msgs = calls[1]!.body.messages as { role: string; content: { type: string }[] }[];
    const lastUser = step2Msgs[step2Msgs.length - 1]!;
    expect(lastUser.role).toBe("user");
    expect(lastUser.content.some((b) => b.type === "tool_result")).toBe(true);
    expect(lastUser.content.some((b) => b.type === "image")).toBe(true);
  });

  test("provider: 'gemini' streams thought + functionCall + functionResponse + inlineData image", async () => {
    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const mockFetch: FetchLike = async (url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), headers, body });

      if (calls.length === 1) {
        return makeSseResponse([
          {
            candidates: [
              {
                content: {
                  parts: [
                    { text: "Checking dimensions...", thought: true },
                    { functionCall: { name: "check_part", args: { id: "flange" } } },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 10, totalTokenCount: 35 },
          },
        ]);
      }
      return makeSseResponse([
        {
          candidates: [
            {
              content: { parts: [{ text: "Gemini native " }] },
            },
          ],
        },
        {
          candidates: [
            {
              content: { parts: [{ text: "verified!" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 55, candidatesTokenCount: 12, totalTokenCount: 67 },
        },
      ]);
    };

    const transport = createByokTransport({
      provider: "gemini",
      apiKey: "AIza-test",
      model: "gemini-2.5-pro",
      systemPrompt: "CAD mode",
      tools: [
        {
          name: "check_part",
          description: "Check part",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: { id: { type: "string" } },
          },
          async execute(args) {
            return {
              content: [
                { type: "text", text: `ok:${String(args.id)}` },
                { type: "image", data: "BBBB", mimeType: "image/png" },
              ],
            };
          },
        },
      ],
      fetch: mockFetch,
    });

    using client = new AcpClient(transport);
    await client.initialize();
    const { sessionId } = await client.newSession();
    const turn = await client.prompt(sessionId, "Verify flange");

    expect(turn.text).toBe("Gemini native verified!");
    expect(turn.thoughts).toBe("Checking dimensions...");
    expect(turn.usage).toEqual({ inputTokens: 80, outputTokens: 22, totalTokens: 102 });
    expect(calls[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    expect(calls[0]!.headers["x-goog-api-key"]).toBe("AIza-test");
    // Verify schema sanitization removed additionalProperties
    const decls = (calls[0]!.body.tools as { functionDeclarations: { parameters: Record<string, unknown> }[] }[])[0]!
      .functionDeclarations;
    expect("additionalProperties" in decls[0]!.parameters).toBe(false);
    // Verify step 2 forwarded functionResponse + inlineData image
    const contents = calls[1]!.body.contents as { role: string; parts: Record<string, unknown>[] }[];
    const lastUser = contents[contents.length - 1]!;
    expect(lastUser.parts.some((p) => "functionResponse" in p)).toBe(true);
    expect(lastUser.parts.some((p) => "inlineData" in p)).toBe(true);
  });
});

describe("AcpSessionStore (headless reactive UI controller)", () => {
  test("notifies subscribers across connect, streaming chunks, model change, and reset", async () => {
    const mockFetch: FetchLike = async () =>
      makeSseResponse([
        { choices: [{ delta: { reasoning: "Step 1" } }] },
        { choices: [{ delta: { content: "Hi " } }] },
        { choices: [{ delta: { content: "store!" }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
        "[DONE]",
      ]);

    using store = new AcpSessionStore({
      createTransport: () =>
        createByokTransport({
          apiKey: "k",
          model: "m1",
          availableModels: [{ id: "m1" }, { id: "m2" }],
          fetch: mockFetch,
        }),
    });

    let notifications = 0;
    const unsub = store.subscribe(() => {
      notifications++;
    });

    expect(store.getSnapshot().status).toBe("idle");
    await store.send("Hello store");

    const snap = store.getSnapshot();
    expect(notifications).toBeGreaterThan(3);
    expect(snap.status).toBe("ready");
    expect(snap.messages.length).toBe(2);
    expect(snap.messages[0]!.role).toBe("user");
    expect(snap.messages[0]!.text).toBe("Hello store");
    expect(snap.messages[1]!.role).toBe("assistant");
    expect(snap.messages[1]!.thoughts).toBe("Step 1");
    expect(snap.messages[1]!.text).toBe("Hi store!");
    expect(snap.usage).toEqual({ inputTokens: 10, outputTokens: 4, totalTokens: 14 });

    await store.setModel("m2");
    expect(store.getSnapshot().configOptions[0]?.currentValue).toBe("m2");

    store.reset();
    expect(store.getSnapshot().status).toBe("idle");
    expect(store.getSnapshot().messages.length).toBe(0);
    unsub();
  });
});

describe("review fixes", () => {
  test("VERSION matches package.json", async () => {
    const pkg = (await Bun.file(resolve(import.meta.dir, "../package.json")).json()) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  test("cancelling mid tool loop still answers every tool call in the history", async () => {
    const bodies: { messages: { role: string; tool_call_id?: string; tool_calls?: { id: string }[] }[] }[] = [];
    const mockFetch: FetchLike = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      if (bodies.length === 1) {
        return makeSseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "c1", type: "function", function: { name: "slow", arguments: "{}" } },
                    { index: 1, id: "c2", type: "function", function: { name: "slow", arguments: "{}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
          "[DONE]",
        ]);
      }
      return makeSseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]);
    };
    let sessionId = "";
    let client!: AcpClient;
    const transport = createByokTransport({
      apiKey: "k",
      model: "m",
      fetch: mockFetch,
      tools: [
        {
          name: "slow",
          inputSchema: { type: "object", properties: {} },
          async execute() {
            await client.cancel(sessionId);
            await new Promise((r) => setTimeout(r, 10));
            return "done";
          },
        },
      ],
    });
    client = new AcpClient(transport);
    try {
      await client.initialize();
      sessionId = (await client.newSession()).sessionId;
      expect((await client.prompt(sessionId, "go")).stopReason).toBe("cancelled");
      await client.prompt(sessionId, "again");
      const msgs = bodies[1]!.messages;
      const asked = msgs.flatMap((m) => m.tool_calls?.map((t) => t.id) ?? []);
      const answered = msgs.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
      expect(answered.sort()).toEqual(asked.sort());
    } finally {
      client.dispose();
    }
  });

  test("closing the HTTP/SSE transport aborts an open stream", async () => {
    let aborted = false;
    const mockFetch: FetchLike = async (_url, init) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    };
    const transport = createHttpSseTransport("http://example.invalid/acp", { fetch: mockFetch });
    await transport.send({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: {} });
    transport.close();
    expect(aborted).toBe(true);
  });
});

describe("permission handlers", () => {
  const params = {
    options: [
      { optionId: "always", kind: "allow_always" },
      { optionId: "once", kind: "allow_once" },
      { optionId: "never", kind: "reject_always" },
    ],
  };

  test("approveAllPermissions prefers allow_once", async () => {
    expect(await approveAllPermissions(params)).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
  });

  test("rejectAllPermissions falls back to reject_always, then cancels", async () => {
    expect(await rejectAllPermissions(params)).toEqual({ outcome: { outcome: "selected", optionId: "never" } });
    expect(await rejectAllPermissions({ options: [{ optionId: "ok", kind: "allow_once" }] })).toEqual({
      outcome: { outcome: "cancelled" },
    });
  });
});

describe("bridge environment", () => {
  test("unsetEnv removes variables from the spawned agent's environment", async () => {
    process.env.ACP_WEB_TEST_SECRET = "s3cret";
    process.env.ACP_WEB_TEST_KEEP = "kept";
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: [resolve(import.meta.dir, "fixtures/mock-stdio-agent.mjs")],
      unsetEnv: ["ACP_WEB_TEST_SECRET"],
      port: 0,
    });
    try {
      using client = new AcpClient(createWebSocketTransport(bridge.url));
      const get = (name: string) => client.request<{ value: string | null }>("test/env", { name });
      expect((await get("ACP_WEB_TEST_SECRET")).value).toBeNull();
      expect((await get("ACP_WEB_TEST_KEEP")).value).toBe("kept");
    } finally {
      await bridge.close();
      delete process.env.ACP_WEB_TEST_SECRET;
      delete process.env.ACP_WEB_TEST_KEEP;
    }
  });

  test("buildAgentEnv merges env and then unsets", () => {
    const env = buildAgentEnv({ env: { B: "2" }, unsetEnv: ["A"] }, { A: "1", PATH: "/bin" });
    expect(env).toEqual({ B: "2", PATH: "/bin" });
  });

  test("warns when a Claude agent would receive ANTHROPIC_API_KEY", () => {
    const base = { ANTHROPIC_API_KEY: "sk-test" };
    expect(claudeApiKeyWarning({ agentCommand: "claude-agent-acp" }, base)).toContain("--unset-env ANTHROPIC_API_KEY");
    expect(
      claudeApiKeyWarning({ agentCommand: "npx", agentArgs: ["@agentclientprotocol/claude-agent-acp"] }, base),
    ).toBeDefined();
    expect(
      claudeApiKeyWarning({ agentCommand: "/usr/bin/claude-agent-acp", unsetEnv: ["ANTHROPIC_API_KEY"] }, base),
    ).toBeUndefined();
    expect(claudeApiKeyWarning({ agentCommand: "codex" }, base)).toBeUndefined();
    expect(claudeApiKeyWarning({ agentCommand: "claude-agent-acp" }, {})).toBeUndefined();
  });
});
