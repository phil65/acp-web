import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { resolve } from "node:path";
import {
  AcpClient,
  AcpError,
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
import { startAcpBridge } from "../src/bridge.js";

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
      { jsonrpc: "2.0", id: 10, result: { outcome: { outcome: "selected", optionId: "ok" } } },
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
});
