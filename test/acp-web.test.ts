import { describe, expect, test } from "bun:test";
import { createServer, get as httpGet } from "node:http";
import { resolve } from "node:path";
import {
  AcpClient,
  AcpError,
  AcpSessionStore,
  approveAllPermissions,
  ByokAcpAgent,
  createByokTransport,
  createHttpSseTransport,
  createMemoryTransportPair,
  createWebSocketTransport,
  PROTOCOL_VERSION,
  QUOTA_EXCEEDED,
  rejectAllPermissions,
  REQUEST_CANCELLED,
  toolsFromMcpHandler,
  type ContentBlock,
  type AcpTransport,
  type FetchLike,
  type JsonRpcMessage,
  type McpHandlerLike,
  type RequestPermissionRequest,
  type SessionUpdate,
} from "../src/index.js";
import { buildAgentEnv, claudeApiKeyWarning, parseMcpCliSpec, startAcpBridge } from "../src/bridge.js";
import { createStdioTransport } from "../src/stdio.js";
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

describe("ByokAcpAgent + AcpClient (ACP v2 native)", () => {
  test("streams reasoning, assistant text, usage, systemPrompt, and retains multi-turn history", async () => {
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
      discoverModels: false,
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
    expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(init.info.name).toBe("acp-web-byok");
    expect(client.agentCapabilities?.session?.systemPrompt).toBeDefined();
    expect(client.agentCapabilities?.session?.prompt?.image).toEqual({});

    const session = await client.newSession({ systemPrompt: "Always reply in metric units." });
    expect(session.sessionId.startsWith("byok_")).toBe(true);
    expect(session.configOptions?.[0]?.configId).toBe("model");
    expect(session.configOptions?.[0]?.currentValue).toBe("anthropic/claude-sonnet-4");

    const updates: SessionUpdate[] = [];
    const r1 = await client.prompt(session.sessionId, "Design a bracket", {
      onUpdate: (u) => updates.push(u),
    });

    expect(r1.messageId).toBeTruthy();
    expect(r1.stopReason).toBe("end_turn");
    expect(r1.thoughts).toBe("Thinking about CAD...");
    expect(r1.text).toBe("Hello from BYOK!");
    expect(r1.usage).toEqual({ inputTokens: 12, outputTokens: 5, totalTokens: 17 });
    expect(updates.some((u) => u.sessionUpdate === "user_message")).toBe(true);
    expect(updates.some((u) => u.sessionUpdate === "session_info_update")).toBe(true);
    expect(updates.some((u) => u.sessionUpdate === "state_update" && u.state === "running")).toBe(true);
    expect(updates.some((u) => u.sessionUpdate === "state_update" && u.state === "idle")).toBe(true);

    // Switch model via ACP v2 config option and run second turn
    await client.setConfigOption(session.sessionId, "model", "google/gemini-2.5-pro");
    const r2 = await client.prompt(session.sessionId, "Add 4 mounting holes");
    expect(r2.text).toBe("Second turn remembers turn 1.");

    expect(seenBodies.length).toBe(2);
    expect(seenBodies[1]!.model).toBe("google/gemini-2.5-pro");
    const msgs = seenBodies[1]!.messages as { role: string; content: string }[];
    expect(msgs.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(msgs[0]!.content).toBe("You are a CAD assistant.\n\nAlways reply in metric units.");
    expect(msgs[2]!.content).toBe("Hello from BYOK!");

    const list = await client.listSessions();
    expect(list.sessions.length).toBe(1);
    expect(list.sessions[0]!.title).toBe("Design a bracket");

    await client.closeSession(session.sessionId);
    const listAfter = await client.listSessions();
    expect(listAfter.sessions.length).toBe(0);
  });

  test("rejects prompt() with AcpError when an in-flight BYOK turn fails", async () => {
    const mockFetch: FetchLike = async () =>
      new Response("Upstream overloaded", { status: 503, statusText: "Service Unavailable" });

    const transport = createByokTransport({
      discoverModels: false,
      apiKey: "test-key",
      model: "openai/gpt-4.1",
      fetch: mockFetch,
    });

    using client = new AcpClient(transport);
    await client.initialize();
    const { sessionId } = await client.newSession();

    let caught: unknown;
    try {
      await client.prompt(sessionId, "Fail please");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as AcpError).code).toBe(-32503);
    expect((caught as AcpError).message).toContain("503");
  });

  test("executes multi-step MCP tools (toolsFromMcpHandler) and feeds returned PNGs back to vision model", async () => {
    const fakePngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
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
        return makeSseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_cad_1",
                      type: "function",
                      function: { name: "render_", arguments: '{"pa' },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, function: { name: "preview", arguments: 'rt":"flange"}' } }],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
          "[DONE]",
        ]);
      }

      return makeSseResponse([
        { choices: [{ delta: { content: "The flange looks clean with 6 faces." }, finish_reason: "stop" }] },
        "[DONE]",
      ]);
    };

    const standalone = await toolsFromMcpHandler(mockFormcadMcp);
    expect(standalone.length).toBe(1);
    expect(standalone[0]!.name).toBe("render_preview");

    const transport = createByokTransport({
      discoverModels: false,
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
      discoverModels: false,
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

  test("persists, lists, and resumes sessions via storage adapter with replayFrom", async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const mockFetch: FetchLike = async () =>
      makeSseResponse([{ choices: [{ delta: { content: "Saved answer" }, finish_reason: "stop" }] }, "[DONE]"]);

    const t1 = createByokTransport({ discoverModels: false, apiKey: "k", model: "m1", storage, fetch: mockFetch });
    const c1 = new AcpClient(t1);
    await c1.initialize();
    const { sessionId } = await c1.newSession();
    await c1.prompt(sessionId, "Remember me");
    c1.dispose();

    const t2 = createByokTransport({ discoverModels: false, apiKey: "k", model: "m1", storage, fetch: mockFetch });
    const c2 = new AcpClient(t2);
    await c2.initialize();
    const listed = await c2.listSessions();
    expect(listed.sessions.map((s) => s.sessionId)).toContain(sessionId);
    expect(t2.agent.getSessionHistory(sessionId).length).toBe(2);

    const replayed: SessionUpdate[] = [];
    const unsub = c2.onUpdate((n) => replayed.push(n.update));
    const resumed = await c2.resumeSession({ sessionId, replayFrom: { type: "start" } });
    unsub();
    expect(resumed.configOptions?.[0]?.configId).toBe("model");
    expect(replayed.some((u) => u.sessionUpdate === "user_message")).toBe(true);
    expect(replayed.some((u) => u.sessionUpdate === "agent_message")).toBe(true);
    expect(replayed.some((u) => u.sessionUpdate === "replay_complete")).toBe(true);
    c2.dispose();
  });
});

describe("ACP v2 MCP over ACP & capability gating", () => {
  test("v2 mock agent calls mcp/message (spec shape) and gets { result }, { error }, outer error, and notification", async () => {
    const [clientTransport, agentTransport] = createMemoryTransportPair();
    const receivedNotifications: unknown[] = [];

    const cadMcp: McpHandlerLike = {
      async handleRequest(req) {
        if (req.id === undefined) {
          receivedNotifications.push(req);
          return null;
        }
        if (req.method === "server/discover") {
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2026-07-28", serverInfo: { name: "formcad" } },
          };
        }
        if (req.method === "tools/call" && req.params?.name === "fail_tool") {
          return {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32000, message: "Geometry kernel failed", data: { face: 3 } },
          };
        }
        if (req.method === "ping/null") {
          return { jsonrpc: "2.0", id: req.id, result: null };
        }
        return { jsonrpc: "2.0", id: req.id, result: { ok: true } };
      },
    };

    const agentSeenNewSessions: Record<string, unknown>[] = [];
    const agentSeenResumes: Record<string, unknown>[] = [];
    const mcpResponses = new Map<number, JsonRpcMessage>();
    const pendingResolvers = new Map<number, (msg: JsonRpcMessage) => void>();

    const callClient = (id: number, method: string, params: Record<string, unknown>) =>
      new Promise<JsonRpcMessage>((resolve) => {
        pendingResolvers.set(id, resolve);
        void agentTransport.send({ jsonrpc: "2.0", id, method, params });
      });

    agentTransport.onMessage((msg) => {
      if ("id" in msg && !("method" in msg) && typeof msg.id === "number") {
        mcpResponses.set(msg.id, msg);
        pendingResolvers.get(msg.id)?.(msg);
        pendingResolvers.delete(msg.id);
        return;
      }
      if (!("method" in msg) || !("id" in msg)) return;

      if (msg.method === "initialize") {
        void agentTransport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: "mock-v2-agent", version: "1.0.0" },
            capabilities: {
              session: {
                mcp: { acp: {} },
                systemPrompt: {},
              },
            },
          },
        });
        return;
      }

      if (msg.method === "session/new") {
        agentSeenNewSessions.push(msg.params as Record<string, unknown>);
        void agentTransport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "v2_sess_1" },
        });
        return;
      }

      if (msg.method === "session/resume") {
        agentSeenResumes.push(msg.params as Record<string, unknown>);
        void agentTransport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { configOptions: [] },
        });
      }
    });

    using client = new AcpClient(clientTransport, {
      mcpServers: { formcad: cadMcp },
    });

    await client.initialize();
    await client.newSession({
      cwd: "/workspace",
      systemPrompt: "Use formcad tools only.",
      _meta: { claudeCode: { options: { tools: [], strictMcpConfig: true } } },
    });

    expect(agentSeenNewSessions).toHaveLength(1);
    const sentNew = agentSeenNewSessions[0]!;
    expect(sentNew.cwd).toBe("/workspace");
    expect(sentNew.systemPrompt).toEqual({
      mode: "append",
      content: [{ type: "text", text: "Use formcad tools only." }],
    });
    expect(sentNew._meta).toEqual({
      claudeCode: { options: { tools: [], strictMcpConfig: true } },
    });
    const declaredServers = sentNew.mcpServers as { type: string; name: string; serverId: string }[];
    expect(declaredServers).toHaveLength(1);
    expect(declaredServers[0]!.type).toBe("acp");
    expect(declaredServers[0]!.name).toBe("formcad");
    const serverId = declaredServers[0]!.serverId;
    expect(typeof serverId).toBe("string");
    expect(serverId.length).toBeGreaterThan(0);

    // resumeSession also auto-appends the acp MCP server
    await client.resumeSession({ sessionId: "v2_sess_1", cwd: "/workspace" });
    expect(agentSeenResumes[0]?.mcpServers).toEqual([{ type: "acp", name: "formcad", serverId }]);

    // 1. Successful mcp/message request -> { result }
    const rOk = await callClient(101, "mcp/message", {
      serverId,
      requestId: "mcp-1",
      method: "server/discover",
      params: {},
    });
    expect(rOk).toEqual({
      jsonrpc: "2.0",
      id: 101,
      result: {
        result: { protocolVersion: "2026-07-28", serverInfo: { name: "formcad" } },
      },
    });

    // 2. Successful null result -> { result: null } (carrier key preserved)
    const rNull = await callClient(102, "mcp/message", {
      serverId,
      requestId: "mcp-2",
      method: "ping/null",
    });
    expect(rNull).toEqual({
      jsonrpc: "2.0",
      id: 102,
      result: { result: null },
    });

    // 3. Inner MCP error -> outer success carrying { error }
    const rInnerErr = await callClient(103, "mcp/message", {
      serverId,
      requestId: "mcp-3",
      method: "tools/call",
      params: { name: "fail_tool" },
    });
    expect(rInnerErr).toEqual({
      jsonrpc: "2.0",
      id: 103,
      result: {
        error: { code: -32000, message: "Geometry kernel failed", data: { face: 3 } },
      },
    });

    // 4. Unknown serverId -> outer JSON-RPC error
    const rUnknown = await callClient(104, "mcp/message", {
      serverId: "does-not-exist",
      requestId: "mcp-4",
      method: "tools/list",
    });
    expect("error" in rUnknown && rUnknown.error?.code).toBe(-32002);

    // 5. Incoming mcp/message notification -> forwarded without id, no reply sent
    const countBefore = mcpResponses.size;
    await agentTransport.send({
      jsonrpc: "2.0",
      method: "mcp/message",
      params: {
        serverId,
        requestId: "mcp-1",
        method: "notifications/initialized",
        params: { ready: true },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(receivedNotifications).toEqual([
      {
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: { ready: true },
      },
    ]);
    expect(mcpResponses.size).toBe(countBefore);

    // 6. Default permission handler rejects v2 permission request
    const rPerm = await callClient(105, "session/request_permission", {
      sessionId: "v2_sess_1",
      title: "Run shell command",
      subject: {
        type: "command",
        command: "rm -rf /",
        cwd: "/workspace",
      },
      options: [
        { optionId: "deny", name: "Deny", kind: "reject_once" },
        { optionId: "ok", name: "Allow", kind: "allow_once" },
      ],
    });
    expect(rPerm).toEqual({
      jsonrpc: "2.0",
      id: 105,
      result: { outcome: { outcome: "selected", optionId: "deny" } },
    });
  });

  test("omits ACP mcpServers and systemPrompt when agent does not advertise those capabilities", async () => {
    const [clientTransport, agentTransport] = createMemoryTransportPair();
    const seenNew: Record<string, unknown>[] = [];
    const seenResume: Record<string, unknown>[] = [];

    agentTransport.onMessage((msg) => {
      if (!("method" in msg) || !("id" in msg)) return;
      if (msg.method === "initialize") {
        void agentTransport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: "minimal-v2-agent", version: "1.0.0" },
            capabilities: {
              // No session.mcp.acp and no session.systemPrompt
              session: {},
            },
          },
        });
      } else if (msg.method === "session/new") {
        seenNew.push(msg.params as Record<string, unknown>);
        void agentTransport.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
      } else if (msg.method === "session/resume") {
        seenResume.push(msg.params as Record<string, unknown>);
        void agentTransport.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    });

    const dummyMcp: McpHandlerLike = {
      async handleRequest(req) {
        return { jsonrpc: "2.0", id: req.id ?? null, result: {} };
      },
    };

    using client = new AcpClient(clientTransport, { mcpServers: { local: dummyMcp } });
    await client.initialize();
    await client.newSession({ systemPrompt: "Should be dropped" });
    await client.resumeSession({ sessionId: "s1", systemPrompt: "Also dropped" });

    expect(seenNew[0]?.mcpServers).toEqual([]);
    expect(seenNew[0]).not.toHaveProperty("systemPrompt");
    expect(seenResume[0]?.mcpServers).toEqual([]);
    expect(seenResume[0]).not.toHaveProperty("systemPrompt");

    // Relative cwd is rejected before hitting the wire
    await expect(client.newSession({ cwd: "relative/dir" })).rejects.toBeInstanceOf(AcpError);
  });

  test("rejects an in-flight prompt() if the transport closes before idle, and supports systemPrompt override mode", async () => {
    const seenBodies: Record<string, unknown>[] = [];
    const mockFetch: FetchLike = async (_url, init) => {
      seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return makeSseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]);
    };

    const transport = createByokTransport({
      discoverModels: false,
      apiKey: "k",
      model: "m",
      systemPrompt: "Default prompt",
      fetch: mockFetch,
    });
    using client = new AcpClient(transport);
    await client.initialize();
    const { sessionId } = await client.newSession({
      systemPrompt: { mode: "override", content: [{ type: "text", text: "Overridden prompt" }] },
    });
    await client.prompt(sessionId, "hi");
    const msgs = seenBodies[0]!.messages as { role: string; content: string }[];
    expect(msgs[0]).toEqual({ role: "system", content: "Overridden prompt" });

    // Transport closing after session/prompt ack but before idle rejects prompt()
    const [c2t, a2t] = createMemoryTransportPair();
    a2t.onMessage((msg) => {
      if (!("method" in msg) || !("id" in msg)) return;
      if (msg.method === "initialize") {
        void a2t.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: 2, info: { name: "hang", version: "1.0.0" }, capabilities: { session: {} } },
        });
      } else if (msg.method === "session/prompt") {
        void a2t.send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "m-1" } });
        setTimeout(() => a2t.close(), 10);
      }
    });
    using c2 = new AcpClient(c2t);
    await c2.initialize();
    await expect(c2.prompt("s1", "hello")).rejects.toBeInstanceOf(AcpError);
  });
});

describe("createHttpSseTransport", () => {
  test("talks to a server that answers in each POST's response (JSON or SSE)", async () => {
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
            result: {
              protocolVersion: 2,
              info: { name: "remote-http-acp", version: "2.0.0" },
              capabilities: { session: {} },
            },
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
            id: body.id,
            result: { messageId: "http_msg_1" },
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "state_update", state: "running" },
            },
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m1",
                content: { type: "text", text: "Remote " },
              },
            },
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m1",
                content: { type: "text", text: "SSE OK!" },
              },
            },
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "state_update",
                state: "idle",
                stopReason: "end_turn",
              },
            },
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
      expect(init.info.name).toBe("remote-http-acp");
      expect(seenAuth).toBe("ctx_secret");

      const turn = await client.prompt("s1", "Ping remote server");
      expect(turn.messageId).toBe("http_msg_1");
      expect(turn.text).toBe("Remote SSE OK!");
      expect(turn.stopReason).toBe("end_turn");
      expect(seenSessionHeader).toBe("srv_sess_42");

      await expect(client.request("unknown/method")).rejects.toBeInstanceOf(AcpError);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("startAcpBridge + createWebSocketTransport", () => {
  test("bridges a v1 local stdio ACP subprocess through the compat layer including >126-byte frames", async () => {
    const fixturePath = resolve(import.meta.dir, "fixtures/mock-stdio-agent.mjs");
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: [fixturePath],
      port: 0,
      allowOrigins: ["https://phil65.github.io"],
    });

    try {
      const healthRes = await fetch(`http://${bridge.host}:${bridge.port}/health`, {
        headers: { Origin: "https://phil65.github.io" },
      });
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("access-control-allow-origin")).toBe("https://phil65.github.io");
      const healthJson = (await healthRes.json()) as { ok: boolean };
      expect(healthJson.ok).toBe(true);

      const transport = createWebSocketTransport(bridge.url);
      using client = new AcpClient(transport);

      const init = await client.initialize();
      expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(init.info.name).toBe("mock-stdio-acp");

      const { sessionId } = await client.newSession();
      expect(sessionId).toBe("stdio_sess_1");

      // Exercise RFC 6455 16-bit extended payload length framing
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

  test("bridges a v2 local stdio ACP subprocess with --mcp injection on session/new and session/resume", async () => {
    const parsed1 = parseMcpCliSpec("npx formcad mcp");
    expect(parsed1).toEqual({ name: "formcad", command: "npx", args: ["formcad", "mcp"] });
    const parsed2 = parseMcpCliSpec("my-cad=bunx formcad mcp");
    expect(parsed2).toEqual({ name: "my-cad", command: "bunx", args: ["formcad", "mcp"] });

    const fixturePath = resolve(import.meta.dir, "fixtures/mock-stdio-agent-v2.mjs");
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: [fixturePath],
      mcpServers: [parsed1],
      port: 0,
    });
    try {
      const health = (await fetch(`http://${bridge.host}:${bridge.port}/health`).then((r) => r.json())) as {
        ok: boolean;
        mcpServers: string[];
      };
      expect(health.mcpServers).toEqual(["formcad"]);

      using client = new AcpClient(createWebSocketTransport(bridge.url));
      const init = await client.initialize();
      expect(init.protocolVersion).toBe(2);
      expect(init.info.name).toBe("mock-stdio-acp-v2");

      const sess = await client.newSession({
        systemPrompt: "Design cleanly.",
        _meta: { claudeCode: { options: { tools: [], strictMcpConfig: true } } },
      });
      expect(sess.sessionId).toBe("stdio_v2_sess_1");
      const received = sess._meta?.receivedMcpServers as {
        type?: string;
        name: string;
        command: string;
        args: string[];
      }[];
      expect(received[0]).toMatchObject({
        type: "stdio",
        name: "formcad",
        command: "npx",
        args: ["formcad", "mcp"],
      });
      expect(sess._meta?.receivedSystemPrompt).toEqual({
        mode: "append",
        content: [{ type: "text", text: "Design cleanly." }],
      });

      // Resumed v2 sessions get injected MCP servers with type: "stdio" too
      const resumed = await client.resumeSession({ sessionId: sess.sessionId });
      const resumedMcp = resumed._meta?.receivedMcpServers as { type?: string; name: string }[];
      expect(resumedMcp.map((s) => ({ type: s.type, name: s.name }))).toEqual([{ type: "stdio", name: "formcad" }]);

      const turn = await client.prompt(sess.sessionId, "hello v2 bridge");
      expect(turn.messageId).toBe("v2_user_1");
      expect(turn.stopReason).toBe("end_turn");
      expect(turn.thoughts).toBe("Checking v2 request...");
      expect(turn.text).toBe("v2 echo: hello v2 bridge");
      expect(turn.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    } finally {
      await bridge.close();
    }
  });

  test("createStdioTransport speaks ACP v2 with a spawned agent, and reports its exit", async () => {
    const fixturePath = resolve(import.meta.dir, "fixtures/mock-stdio-agent-v2.mjs");
    const transport = createStdioTransport({ command: process.execPath, args: [fixturePath] });
    const client = new AcpClient(transport);
    const init = await client.initialize();
    expect(init.protocolVersion).toBe(2);
    expect(init.info.name).toBe("mock-stdio-acp-v2");
    const sess = await client.newSession({ systemPrompt: "Design cleanly." });
    expect(sess._meta?.receivedSystemPrompt).toEqual({
      mode: "append",
      content: [{ type: "text", text: "Design cleanly." }],
    });
    const turn = await client.prompt(sess.sessionId, "hello stdio");
    expect(turn.text).toBe("v2 echo: hello stdio");
    let closedWith: unknown = "open";
    transport.onClose?.((reason) => {
      closedWith = reason;
    });
    client.dispose();
    expect(await transport.exited).toBeNull(); // SIGTERM
    expect(closedWith).toBeUndefined();
    expect(() => transport.send({ jsonrpc: "2.0", method: "x" })).toThrow("closed");
  });

  test("createStdioTransport: a missing executable rejects ready; ANTHROPIC_API_KEY for a Claude agent warns", async () => {
    const missing = createStdioTransport({ command: "acp-web-no-such-agent" });
    await expect(missing.ready).rejects.toThrow(/ENOENT|not found/);
    const warnings: string[] = [];
    const claude = createStdioTransport({
      command: process.execPath,
      args: ["-e", "", "claude-agent-acp"],
      env: { ANTHROPIC_API_KEY: "x" },
      onWarning: (w) => warnings.push(w),
    });
    expect(warnings[0]).toContain("ANTHROPIC_API_KEY is set");
    await claude.exited;
    const quiet: string[] = [];
    const unset = createStdioTransport({
      command: process.execPath,
      args: ["-e", "", "claude-agent-acp"],
      env: { ANTHROPIC_API_KEY: "x" },
      unsetEnv: ["ANTHROPIC_API_KEY"],
      onWarning: (w) => quiet.push(w),
    });
    expect(quiet).toEqual([]);
    await unset.exited;
  });

  test("injects --mcp servers in v1 untagged stdio shape for v1 stdio agent (session/new and session/load)", async () => {
    const parsed1 = parseMcpCliSpec("npx formcad mcp");
    const fixturePath = resolve(import.meta.dir, "fixtures/mock-stdio-agent.mjs");
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: [fixturePath],
      mcpServers: [parsed1],
      port: 0,
    });
    try {
      using client = new AcpClient(createWebSocketTransport(bridge.url));
      await client.initialize();
      const sess = await client.newSession();
      const received = sess._meta?.receivedMcpServers as Record<string, unknown>[];
      expect(received[0]).toEqual({
        name: "formcad",
        command: "npx",
        args: ["formcad", "mcp"],
        env: [],
      });
      expect("type" in received[0]!).toBe(false);

      // v1 session/load gets injected MCP servers too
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

describe("agent process stdio", () => {
  const largeMessage: JsonRpcMessage = { jsonrpc: "2.0", method: "x", params: { data: "x".repeat(4_000_000) } };

  /** Writes the first bytes of "ä" (stderr) and "漢" (stdout), and the rest once a message arrives. */
  const splitUtf8Agent = `
    const line = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "split", params: { text: "漢" } }) + "\\n");
    const cut = line.indexOf("漢") + 1;
    const log = Buffer.from("ä");
    process.stderr.write(log.subarray(0, 1));
    process.stdout.write(Buffer.concat([Buffer.from('{"jsonrpc":"2.0","method":"half"}\\n'), line.subarray(0, cut)]));
    process.stdin.once("data", () => {
      process.stderr.write(log.subarray(1));
      process.stdout.write(line.subarray(cut));
    });
  `;

  /** Answers the agent's first message, which makes it write the rest, and returns the second. */
  function secondMessage(transport: AcpTransport): Promise<JsonRpcMessage> {
    return new Promise((resolveMessage) => {
      transport.onMessage((message) => {
        if ("method" in message && message.method === "half") void transport.send({ jsonrpc: "2.0", method: "go" });
        else resolveMessage(message);
      });
    });
  }

  test("createStdioTransport: an agent that exits without reading its input closes the transport", async () => {
    const transport = createStdioTransport({ command: process.execPath, args: ["-e", "process.exit(3)"] });
    const closed = new Promise<unknown>((r) => transport.onClose?.(r));
    void transport.send(largeMessage);
    expect(await transport.exited).toBe(3);
    expect(String(await closed)).toContain("Agent exited with code 3");
  });

  test("the bridge survives a client that leaves while its agent has not read its message", async () => {
    let agentExited!: () => void;
    const exited = new Promise<void>((r) => {
      agentExited = r;
    });
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: ["-e", "setInterval(() => {}, 1000)"], // never reads
      port: 0,
      onLog: (line) => {
        if (line.startsWith("ACP agent exited")) agentExited();
      },
    });
    try {
      const transport = createWebSocketTransport(bridge.url);
      await transport.ready;
      await transport.send(largeMessage);
      transport.close();
      await exited; // the bridge ended the agent, with the message still unwritten
      expect((await fetch(`http://${bridge.host}:${bridge.port}/health`)).status).toBe(200);
    } finally {
      await bridge.close();
    }
  });

  test("the bridge answers only requests that name this machine", async () => {
    const status = (bridge: { port: number }, hostHeader: string) =>
      new Promise<number>((resolve, reject) => {
        const headers = { host: hostHeader };
        httpGet({ host: "127.0.0.1", port: bridge.port, path: "/health", headers }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        }).on("error", reject);
      });
    const bridge = await startAcpBridge({ agentCommand: "none", port: 0 });
    try {
      const { port } = bridge;
      for (const name of [`127.0.0.1:${port}`, `localhost:${port}`, "LOCALHOST", `[::1]:${port}`, "192.168.1.5:80"])
        expect([name, await status(bridge, name)]).toEqual([name, 200]);
      for (const name of [`page.example:${port}`, "localhost.page.example", "127.0.0.1.page.example", "a b"])
        expect([name, await status(bridge, name)]).toEqual([name, 403]);
    } finally {
      await bridge.close();
    }
    const open = await startAcpBridge({ agentCommand: "none", port: 0, allowOrigins: ["*"] });
    try {
      expect(await status(open, "page.example")).toBe(200);
    } finally {
      await open.close();
    }
  });

  test("the bridge kills agents that do not end when they are asked to", async () => {
    // Says its pid once it ignores SIGTERM.
    const stubborn = `process.on("SIGTERM", () => {}); process.stdin.resume(); setInterval(() => {}, 1000);
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "pid", params: { pid: process.pid } }));`;
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: ["-e", stubborn],
      port: 0,
      killAfterMs: 50,
    });
    const connect = async () => {
      const transport = createWebSocketTransport(bridge.url);
      const message = new Promise<JsonRpcMessage>((r) => transport.onMessage(r));
      await transport.ready;
      const { params } = (await message) as unknown as { params: { pid: number } };
      return { transport, pid: params.pid };
    };
    const runs = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    const [left, stays] = [await connect(), await connect()];
    left.transport.close();
    while (runs(left.pid)) await new Promise((r) => setTimeout(r, 5));
    expect(runs(stays.pid)).toBe(true);
    await bridge.close();
    expect(runs(stays.pid)).toBe(false);
  });

  test("createStdioTransport keeps a character together that the agent wrote in two chunks", async () => {
    let stderr = "";
    const transport = createStdioTransport({
      command: process.execPath,
      args: ["-e", splitUtf8Agent],
      onStderr: (chunk) => {
        stderr += chunk;
      },
    });
    expect(await secondMessage(transport)).toEqual({ jsonrpc: "2.0", method: "split", params: { text: "漢" } });
    transport.close();
    await transport.exited;
    expect(stderr).toBe("ä");
  });

  test("createStdioTransport: send() throws immediately after close()", async () => {
    const transport = createStdioTransport({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 5000)"],
    });
    await transport.ready;
    transport.close();
    expect(() => transport.send({ jsonrpc: "2.0", id: 1, method: "initialize" })).toThrow(
      "The agent process has closed",
    );
    await transport.exited;
  });

  test("AcpClient rejects requests and drops notifications when disposed or closed while awaiting transport.ready", async () => {
    // 1. Disposed immediately after starting a request on an already-ready transport (microtask yield).
    const stdio = createStdioTransport({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 5000)"],
    });
    await stdio.ready;
    const client = new AcpClient(stdio);
    const req = client.initialize();
    client.dispose();
    await expect(req).rejects.toThrow("AcpClient has been disposed");
    await stdio.exited;

    // 2. Transport closes while ready is pending: request rejects and notify never sends.
    let resolveReady!: () => void;
    let onCloseHandler: ((reason?: unknown) => void) | undefined;
    const sent: JsonRpcMessage[] = [];
    const transport: AcpTransport = {
      ready: new Promise<void>((r) => {
        resolveReady = r;
      }),
      send(msg) {
        sent.push(msg);
      },
      onMessage() {
        return () => {};
      },
      onClose(handler) {
        onCloseHandler = handler;
        return () => {};
      },
      close() {},
    };
    const c2 = new AcpClient(transport);
    const p2 = c2.request("ping");
    const n2 = c2.notify("note");
    onCloseHandler?.("gone");
    resolveReady();
    await expect(p2).rejects.toThrow("ACP transport closed");
    await n2;
    expect(sent).toEqual([]);
  });

  test("a request after the connection failed says why", async () => {
    const client = new AcpClient(createStdioTransport({ command: "/no/such-agent" }));
    await new Promise<void>((resolve) => client.onClose(() => resolve()));
    await expect(client.initialize()).rejects.toThrow("ENOENT");
    client.dispose();
  });

  test("createWebSocketTransport does not cause an unhandled rejection when closed or failing before open", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      class ClosingSocket {
        readyState = 0;
        #listeners = new Map<string, Set<(ev: { code?: number }) => void>>();
        addEventListener(type: string, cb: (ev: { code?: number }) => void): void {
          let set = this.#listeners.get(type);
          if (!set) {
            set = new Set();
            this.#listeners.set(type, set);
          }
          set.add(cb);
        }
        send(): void {}
        close(): void {
          this.readyState = 3;
          queueMicrotask(() => {
            for (const cb of this.#listeners.get("close") ?? []) cb({ code: 0 });
          });
        }
      }

      // Disposing without awaiting ready must not trigger unhandledRejection.
      const unawaited = new AcpClient(
        createWebSocketTransport("ws://127.0.0.1:1", {
          WebSocket: ClosingSocket as unknown as typeof WebSocket,
        }),
      );
      unawaited.dispose();
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);

      // Callers that do await ready still observe the rejection.
      const awaited = createWebSocketTransport("ws://127.0.0.1:1", {
        WebSocket: ClosingSocket as unknown as typeof WebSocket,
      });
      awaited.close();
      await expect(awaited.ready).rejects.toThrow("ACP WebSocket closed before open");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("the bridge keeps a character together that the agent wrote in two chunks", async () => {
    let stderr = "";
    let logged!: () => void;
    const stderrDone = new Promise<void>((r) => {
      logged = r;
    });
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: ["-e", splitUtf8Agent],
      port: 0,
      onStderr: (chunk) => {
        stderr += chunk;
      },
      onLog: (line) => {
        if (line.startsWith("ACP agent exited")) logged();
      },
    });
    try {
      const transport = createWebSocketTransport(bridge.url);
      expect(await secondMessage(transport)).toEqual({ jsonrpc: "2.0", method: "split", params: { text: "漢" } });
      transport.close();
      await stderrDone;
      expect(stderr).toBe("ä");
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
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Planning tool..." },
          },
          {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "toolu_1", name: "ping_cad", input: {} },
          },
          {
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: '{"part":"gear"}' },
          },
          { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 15 } },
        ]);
      }
      return makeSseResponse([
        {
          type: "message_start",
          message: { usage: { input_tokens: 10, cache_read_input_tokens: 40, cache_creation_input_tokens: 30 } },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Anthropic native " },
        },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "works!" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
      ]);
    };

    const transport = createByokTransport({
      discoverModels: false,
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
    expect(turn.usage).toEqual({
      inputTokens: 120,
      cachedReadTokens: 40,
      cachedWriteTokens: 30,
      outputTokens: 25,
      totalTokens: 145,
    });
    expect(calls.map((c) => c.body.cache_control)).toEqual([{ type: "ephemeral" }, { type: "ephemeral" }]);
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]!.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    expect(calls[0]!.headers["x-api-key"]).toBe("sk-ant-test");
    expect(calls[0]!.body.system).toBe("Be concise.");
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
      discoverModels: false,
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
    const decls = (calls[0]!.body.tools as { functionDeclarations: { parameters: Record<string, unknown> }[] }[])[0]!
      .functionDeclarations;
    expect("additionalProperties" in decls[0]!.parameters).toBe(false);
    const contents = calls[1]!.body.contents as { role: string; parts: Record<string, unknown>[] }[];
    const lastUser = contents[contents.length - 1]!;
    expect(lastUser.parts.some((p) => "functionResponse" in p)).toBe(true);
    expect(lastUser.parts.some((p) => "inlineData" in p)).toBe(true);
  });

  test("provider: 'gemini' sends a function call back with its id and thought signature", async () => {
    const bodies: { contents: { role: string; parts: Record<string, unknown>[] }[] }[] = [];
    const parts = [
      { functionCall: { id: "fc-1", name: "look", args: { at: 1 } }, thoughtSignature: "c2ln" },
      { functionCall: { id: "fc-2", name: "look", args: { at: 2 } } }, // only the first of parallel calls has one
    ];
    const storage = new Map<string, string>();
    const options = {
      discoverModels: false,
      apiKey: "k",
      storage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) },
      tools: [{ name: "look", execute: async () => "seen" }],
      fetch: (async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        const answer = [{ text: "Done." }];
        return makeSseResponse([{ candidates: [{ content: { parts: bodies.length === 1 ? parts : answer } }] }]);
      }) satisfies FetchLike,
    };
    using client = new AcpClient(createByokTransport({ ...options, provider: "gemini", model: "gemini-flash-latest" }));
    await client.initialize();
    const { sessionId } = await client.newSession();
    expect((await client.prompt(sessionId, "Look twice")).text).toBe("Done.");
    const [, call, response] = bodies[1]!.contents;
    expect(call).toEqual({ role: "model", parts });
    expect(response!.parts.map((p) => (p.functionResponse as { id: string }).id)).toEqual(["fc-1", "fc-2"]);

    // The same session on another provider: its API does not know these fields.
    using other = new AcpClient(createByokTransport({ ...options, provider: "openai", model: "m" }));
    await other.initialize();
    await other.resumeSession({ sessionId });
    await other.prompt(sessionId, "And now?");
    const { messages } = bodies.at(-1) as unknown as { messages: { tool_calls?: object[] }[] };
    expect(messages.find((m) => m.tool_calls)!.tool_calls!.map((tc) => Object.keys(tc))).toEqual([
      ["id", "type", "function"],
      ["id", "type", "function"],
    ]);
  });
});

describe("provider errors in a response with status 200", () => {
  const json = (body: object) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const overloaded = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };

  /** Runs a turn against `response` and returns its error, the text shown before it and the tool runs. */
  async function failingTurn(provider: "openai" | "anthropic" | "gemini", response: Response) {
    let toolRuns = 0;
    const transport = createByokTransport({
      discoverModels: false,
      provider,
      apiKey: "k",
      model: "m",
      fetch: async () => response,
      tools: [
        {
          name: "clear",
          execute: async () => {
            toolRuns++;
            return "ok";
          },
        },
      ],
    });
    using client = new AcpClient(transport);
    await client.initialize();
    const { sessionId } = await client.newSession();
    let text = "";
    const error = (await client
      .prompt(sessionId, "q", {
        onUpdate: (u) => {
          if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") text += u.content.text;
        },
      })
      .catch((e) => e)) as AcpError;
    expect(error).toBeInstanceOf(AcpError);
    const history = transport.agent.getSessionHistory(sessionId).map((m) => m.role);
    return { code: error.code, message: error.message, text, toolRuns, history };
  }

  test("OpenRouter: an error event in the middle of the stream", async () => {
    const response = makeSseResponse([
      { choices: [{ delta: { content: "The answer is" }, error: null }], error: null },
      {
        error: { code: 502, message: "Provider disconnected unexpectedly" },
        choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }],
      },
    ]);
    expect(await failingTurn("openai", response)).toEqual({
      code: -32502,
      message: "Model API error (502): Provider disconnected unexpectedly",
      text: "The answer is",
      toolRuns: 0,
      history: ["user"],
    });
  });

  test("OpenRouter: an error in the choice, or only its finish_reason", async () => {
    const inChoice = makeSseResponse([
      { choices: [{ delta: {}, finish_reason: "error", error: { code: "server_error", message: "Failed" } }] },
    ]);
    expect(await failingTurn("openai", inChoice)).toMatchObject({
      code: -32603,
      message: "Model API error (server_error): Failed",
    });
    const reasonOnly = makeSseResponse([
      { error: null, choices: [{ delta: {}, finish_reason: "error", error: null }] },
    ]);
    expect(await failingTurn("openai", reasonOnly)).toMatchObject({
      code: -32603,
      message: "Model API error: no details given",
    });
  });

  test("OpenRouter: a JSON body that holds only an error, also for a spent limit", async () => {
    expect(await failingTurn("openai", json({ error: { code: 502, message: "Bad gateway" } }))).toMatchObject({
      code: -32502,
      message: "Model API error (502): Bad gateway",
      history: ["user"],
    });
    const spent = { code: 402, message: "Key limit exceeded", metadata: { limit_source: "openrouter_key_limit" } };
    expect(await failingTurn("openai", json({ error: spent }))).toMatchObject({ code: QUOTA_EXCEEDED });
  });

  test("Anthropic: an error event, also after a tool call has started (the tool does not run)", async () => {
    const afterText = makeSseResponse([
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half" } },
      overloaded,
    ]);
    const message = "Anthropic API error (overloaded_error): Overloaded";
    expect(await failingTurn("anthropic", afterText)).toMatchObject({ code: -32603, message, text: "Half" });
    const afterToolStart = makeSseResponse([
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "clear", input: {} } },
      overloaded,
    ]);
    expect(await failingTurn("anthropic", afterToolStart)).toMatchObject({ message, toolRuns: 0, history: ["user"] });
    expect(await failingTurn("anthropic", json(overloaded))).toMatchObject({ message });
  });

  test("Gemini: an error chunk, also in a JSON body", async () => {
    const chunk = { error: { code: 503, message: "The model is overloaded.", status: "UNAVAILABLE" } };
    const half = { candidates: [{ content: { parts: [{ text: "Half" }] } }] };
    const expected = { code: -32503, message: "Gemini API error (503): The model is overloaded.", text: "Half" };
    expect(await failingTurn("gemini", makeSseResponse([half, chunk]))).toMatchObject(expected);
    expect(await failingTurn("gemini", json([half, chunk]))).toMatchObject(expected);
  });
});

describe("tool calls without an id", () => {
  const openAiCall = { index: 0, type: "function", function: { name: "look", arguments: "{}" } };
  const geminiCall = { candidates: [{ content: { parts: [{ functionCall: { name: "look", args: {} } }] } }] };
  const json = (body: object) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  for (const [name, provider, reply] of [
    ["Gemini", "gemini", () => makeSseResponse([geminiCall])],
    [
      "OpenAI-compatible stream",
      "openai",
      () => makeSseResponse([{ choices: [{ delta: { tool_calls: [openAiCall] } }] }, "[DONE]"]),
    ],
    ["OpenAI-compatible JSON", "openai", () => json({ choices: [{ message: { tool_calls: [openAiCall] } }] })],
  ] as const) {
    test(`${name}: every step's call gets its own id, the same in the history`, async () => {
      let calls = 0;
      const transport = createByokTransport({
        discoverModels: false,
        provider,
        apiKey: "k",
        model: "m",
        maxSteps: 2,
        fetch: async () => {
          calls++;
          return reply();
        },
        tools: [{ name: "look", execute: async () => "seen" }],
      });
      using client = new AcpClient(transport);
      await client.initialize();
      const { sessionId } = await client.newSession();
      const first = await client.prompt(sessionId, "go");
      const second = await client.prompt(sessionId, "again");
      expect(calls).toBe(4);
      const ids = [...first.toolCalls, ...second.toolCalls].map((t) => t.toolCallId);
      expect(ids.length).toBe(4);
      expect(new Set(ids).size).toBe(4);
      expect(ids.every((id) => /^[\w-]{1,40}$/.test(id))).toBe(true); // what the providers accept
      const history = transport.agent.getSessionHistory(sessionId);
      expect(history.flatMap((m) => m.tool_calls?.map((t) => t.id) ?? [])).toEqual(ids);
      expect(history.flatMap((m) => (m.role === "tool" ? [m.tool_call_id] : []))).toEqual(ids);
    });
  }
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
          discoverModels: false,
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
    expect(snap.agentInfo?.name).toBe("acp-web-byok");
    expect(snap.agentCapabilities?.session?.systemPrompt).toBeDefined();
    expect(snap.messages.length).toBe(2);
    expect(snap.messages[0]!.role).toBe("user");
    expect(snap.messages[0]!.text).toBe("Hello store");
    expect(snap.messages[1]!.role).toBe("assistant");
    expect(snap.messages[1]!.thoughts).toBe("Step 1");
    expect(snap.messages[1]!.text).toBe("Hi store!");
    expect(snap.usage).toEqual({ inputTokens: 10, outputTokens: 4, totalTokens: 14 });

    await store.setModel("m2");
    expect(store.getSnapshot().configOptions[0]?.configId).toBe("model");
    expect(store.getSnapshot().configOptions[0]?.currentValue).toBe("m2");

    store.reset();
    expect(store.getSnapshot().status).toBe("idle");
    expect(store.getSnapshot().messages.length).toBe(0);
    unsub();
  });

  test("resume() folds replayed history (chunks, thoughts, diffs, usage, commands) and supports follow-up sends", async () => {
    const sentRequests: { method: string; params: unknown }[] = [];
    let emit!: (msg: Record<string, unknown>) => void;

    const createTransport = (): AcpTransport => ({
      onMessage(handler) {
        emit = (msg) => handler(msg as unknown as JsonRpcMessage);
        return () => {};
      },
      send(msg) {
        const req = msg as { id?: number; method: string; params?: Record<string, unknown> };
        sentRequests.push({ method: req.method, params: req.params });
        queueMicrotask(() => {
          if (req.method === "initialize") {
            emit({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                protocolVersion: 2,
                info: { name: "mock-agent", version: "1.0.0" },
                capabilities: { session: { resume: {} } },
              },
            });
          } else if (req.method === "session/resume") {
            const sid = String(req.params?.sessionId ?? "sess-1");
            // Replay turn 1 via chunks, thoughts, tool call with diff, usage, and idle state.
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "user_message_chunk",
                  messageId: "u1",
                  content: { type: "text", text: "Fix " },
                },
              },
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "user_message_chunk",
                  messageId: "u1",
                  content: { type: "text", text: "bug" },
                },
              },
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: { sessionUpdate: "state_update", state: "running" },
              },
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_thought_chunk",
                  messageId: "t1",
                  content: { type: "text", text: "Checking file" },
                },
              },
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc1",
                  name: "edit",
                  title: "Edit src/a.ts",
                  status: "completed",
                  content: [
                    {
                      type: "diff",
                      changes: [{ operation: "modify", path: "/w/src/a.ts" }],
                      patch: {
                        format: "git_patch",
                        text: "diff --git /w/src/a.ts /w/src/a.ts\n--- /w/src/a.ts\n+++ /w/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
                      },
                    },
                  ],
                },
              },
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "a1",
                  content: { type: "text", text: "Fixed it." },
                },
              },
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "token_usage",
                  usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
                },
              },
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
              },
            });
            emit({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                configOptions: [
                  {
                    configId: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "m1",
                    options: [{ value: "m1", name: "M1" }],
                  },
                ],
                availableCommands: [{ name: "review", description: "Review diff" }],
              },
            });
          } else if (req.method === "session/prompt") {
            const sid = String(req.params?.sessionId ?? "sess-1");
            emit({ jsonrpc: "2.0", id: req.id, result: { messageId: "u2" } });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: sid, update: { sessionUpdate: "state_update", state: "running" } },
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "a2",
                  content: { type: "text", text: "Follow-up reply." },
                },
              },
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
              },
            });
          }
        });
      },
      close() {},
    });

    using store = new AcpSessionStore({
      createTransport,
      sessionParams: { cwd: "/workspace" },
    });

    const sid = await store.resume("sess-42", { replayFrom: { type: "start" } });
    expect(sid).toBe("sess-42");
    expect(sentRequests.find((r) => r.method === "session/resume")?.params).toMatchObject({
      sessionId: "sess-42",
      cwd: "/workspace",
      replayFrom: { type: "start" },
    });

    const snap = store.getSnapshot();
    expect(snap.status).toBe("ready");
    expect(snap.sessionId).toBe("sess-42");
    expect(snap.configOptions[0]?.configId).toBe("model");
    expect(snap.availableCommands[0]?.name).toBe("review");
    expect(snap.messages.length).toBe(2);
    expect(snap.messages[0]!.role).toBe("user");
    expect(snap.messages[0]!.text).toBe("Fix bug");
    expect(snap.messages[1]!.role).toBe("assistant");
    expect(snap.messages[1]!.thoughts).toBe("Checking file");
    expect(snap.messages[1]!.text).toBe("Fixed it.");
    expect(snap.messages[1]!.toolCalls[0]?.diffs?.length).toBe(1);
    expect(snap.messages[1]!.usage).toEqual({ inputTokens: 12, outputTokens: 5, totalTokens: 17 });

    await store.send("Now run tests");
    const after = store.getSnapshot();
    expect(after.status).toBe("ready");
    expect(after.messages.length).toBe(4);
    expect(after.messages[2]!.text).toBe("Now run tests");
    expect(after.messages[3]!.text).toBe("Follow-up reply.");
  });

  test("resume() keeps status streaming for an in-flight turn, supports steering, and settles to ready on idle", async () => {
    let emit!: (msg: Record<string, unknown>) => void;
    let promptDeliverySeen: unknown;

    const createTransport = (): AcpTransport => ({
      onMessage(handler) {
        emit = (msg) => handler(msg as unknown as JsonRpcMessage);
        return () => {};
      },
      send(msg) {
        const req = msg as { id?: number; method: string; params?: Record<string, unknown> };
        queueMicrotask(() => {
          if (req.method === "initialize") {
            emit({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                protocolVersion: 2,
                capabilities: {
                  session: { resume: {}, prompt: { delivery: { steer: {}, queue: {} } } },
                },
              },
            });
          } else if (req.method === "session/resume") {
            const sid = String(req.params?.sessionId);
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: sid, update: { sessionUpdate: "state_update", state: "running" } },
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "a1",
                  content: { type: "text", text: "Working..." },
                },
              },
            });
            emit({ jsonrpc: "2.0", id: req.id, result: {} });
          } else if (req.method === "session/prompt") {
            promptDeliverySeen = req.params?.delivery;
            const sid = String(req.params?.sessionId);
            emit({ jsonrpc: "2.0", id: req.id, result: { messageId: "u-steer" } });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "a2",
                  content: { type: "text", text: "Steered done." },
                },
              },
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
              },
            });
          }
        });
      },
      close() {},
    });

    using store = new AcpSessionStore({ createTransport });
    await store.resume("sess-live");
    expect(store.getSnapshot().status).toBe("streaming");
    expect(store.getSnapshot().messages[0]?.text).toBe("Working...");

    // Sending while resumed turn is active should automatically pick "steer".
    await store.send("Also check edge cases");
    expect(promptDeliverySeen).toBe("steer");
    expect(store.getSnapshot().status).toBe("ready");
    expect(store.getSnapshot().messages.some((m) => m.text === "Steered done.")).toBe(true);
  });
});

describe("review fixes", () => {
  test("VERSION matches package.json", async () => {
    const pkg = (await Bun.file(resolve(import.meta.dir, "../package.json")).json()) as {
      version: string;
    };
    expect(VERSION).toBe(pkg.version);
  });

  test("cancelling mid tool loop still answers every tool call in the history", async () => {
    const bodies: {
      messages: { role: string; tool_call_id?: string; tool_calls?: { id: string }[] }[];
    }[] = [];
    const mockFetch: FetchLike = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      if (bodies.length === 1) {
        return makeSseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "c1",
                      type: "function",
                      function: { name: "slow", arguments: "{}" },
                    },
                    {
                      index: 1,
                      id: "c2",
                      type: "function",
                      function: { name: "slow", arguments: "{}" },
                    },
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
    const transport = createByokTransport({
      discoverModels: false,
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
    const client: AcpClient = new AcpClient(transport);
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
  const params: RequestPermissionRequest = {
    sessionId: "s1",
    title: "Run command",
    subject: { type: "command", command: "ls", cwd: "/" },
    options: [
      { optionId: "always", name: "Always allow", kind: "allow_always" },
      { optionId: "once", name: "Allow once", kind: "allow_once" },
      { optionId: "never", name: "Reject always", kind: "reject_always" },
    ],
  };

  test("approveAllPermissions prefers allow_once", async () => {
    expect(await approveAllPermissions(params)).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    });
  });

  test("rejectAllPermissions falls back to reject_always, then cancels", async () => {
    expect(await rejectAllPermissions(params)).toEqual({
      outcome: { outcome: "selected", optionId: "never" },
    });
    expect(
      await rejectAllPermissions({
        sessionId: "s1",
        title: "Run command",
        options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }],
      }),
    ).toEqual({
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

describe("system prompt modes", () => {
  test("override is refused locally when the agent only supports append", async () => {
    const [clientTransport, agentTransport] = createMemoryTransportPair();
    const seenNew: Record<string, unknown>[] = [];
    agentTransport.onMessage((msg) => {
      if (!("method" in msg) || !("id" in msg)) return;
      if (msg.method === "initialize") {
        void agentTransport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: "append-only", version: "1.0.0" },
            capabilities: { session: { systemPrompt: {} } },
          },
        });
      } else if (msg.method === "session/new") {
        seenNew.push(msg.params as Record<string, unknown>);
        void agentTransport.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
      }
    });
    using client = new AcpClient(clientTransport);
    await client.initialize();
    await expect(
      client.newSession({ systemPrompt: { mode: "override", content: [{ type: "text", text: "x" }] } }),
    ).rejects.toThrow(/does not support system prompt mode "override"/);
    expect(seenNew).toHaveLength(0);
    await client.newSession({ systemPrompt: "appended" });
    expect((seenNew[0]?.systemPrompt as { mode: string }).mode).toBe("append");
  });
});

describe("bridge working directory", () => {
  test("/health and the handle report the agent's absolute cwd", async () => {
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: [resolve(import.meta.dir, "fixtures/mock-stdio-agent.mjs")],
      cwd: "test/../test/fixtures",
      port: 0,
    });
    try {
      const expected = resolve("test/fixtures");
      expect(bridge.cwd).toBe(expected);
      const health = (await fetch(`http://${bridge.host}:${bridge.port}/health`).then((r) => r.json())) as {
        cwd: string;
      };
      expect(health.cwd).toBe(expected);
    } finally {
      await bridge.close();
    }
  });
});

describe("prompt delivery (steer / queue, RFD #1261)", () => {
  async function withV2Agent(
    fn: (client: AcpClient, sessionId: string, updates: SessionUpdate[]) => Promise<void>,
  ): Promise<void> {
    const fixturePath = resolve(import.meta.dir, "fixtures/mock-stdio-agent-v2.mjs");
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: [fixturePath],
      port: 0,
    });
    try {
      using client = new AcpClient(createWebSocketTransport(bridge.url));
      await client.initialize();
      const { sessionId } = await client.newSession();
      const updates: SessionUpdate[] = [];
      client.onUpdate((n) => updates.push(n.update));
      await fn(client, sessionId, updates);
    } finally {
      await bridge.close();
    }
  }

  /** Starts a slow two-step turn and waits until its first step streamed. */
  async function startSlowTurn(client: AcpClient, sessionId: string, text = "slow A") {
    let started!: () => void;
    const firstStep = new Promise<void>((r) => {
      started = r;
    });
    const turn = client.prompt(sessionId, text, {
      onUpdate: (u) => {
        if (u.sessionUpdate === "agent_message_chunk") started();
      },
    });
    await firstStep;
    return { turn }; // wrapped: an async function returning the promise would wait for it
  }

  test("exposes the advertised delivery values", async () => {
    await withV2Agent(async (client) => {
      expect(client.promptDelivery).toEqual(["steer", "queue"]);
      expect(client.agentCapabilities?.session?.prompt?.delivery).toEqual({ steer: {}, queue: {} });
    });
  });

  test("steer joins the running turn: insertion reported, summary from insertion to the same idle", async () => {
    await withV2Agent(async (client, sessionId, updates) => {
      const { turn: first } = await startSlowTurn(client, sessionId);
      const inserted: string[] = [];
      const steer = client.prompt(sessionId, "use the helper", {
        delivery: "steer",
        onInserted: (id) => inserted.push(id),
      });
      const [a, b] = await Promise.all([first, steer]);

      // The steer's user_message came before its response, with output in between.
      expect(inserted).toEqual([b.messageId]);
      expect(b.text).toBe("[steered: use the helper] \n\nstep 2.");
      expect(b.thoughts).toBe("");
      expect(a.text).toBe("step 1 of slow A. \n\n[steered: use the helper] \n\nstep 2.");
      expect(a.stopReason).toBe("end_turn");
      expect(b.stopReason).toBe("end_turn");
      expect(b.usage).toEqual(a.usage!);
      // One turn: running -> idle once, no idle between the two messages.
      const states = updates.filter((u) => u.sessionUpdate === "state_update").map((u) => u.state);
      expect(states).toEqual(["running", "idle"]);
    });
  });

  test("queue waits for the running turn and gets its own turn", async () => {
    await withV2Agent(async (client, sessionId, updates) => {
      const { turn: first } = await startSlowTurn(client, sessionId);
      let insertedAt = -1;
      const queued = client.prompt(sessionId, "run the tests", {
        delivery: "queue",
        onInserted: () => {
          insertedAt = updates.length;
        },
      });
      const [a, q] = await Promise.all([first, queued]);
      expect(a.text).toBe("step 1 of slow A. \n\nstep 2.");
      expect(q.text).toBe("v2 echo: run the tests");
      expect(q.thoughts).toBe("Checking v2 request...");
      // Inserted only after the first turn's idle
      const firstIdle = updates.findIndex((u) => u.sessionUpdate === "state_update" && u.state === "idle");
      expect(insertedAt).toBeGreaterThan(firstIdle);
      const states = updates.filter((u) => u.sessionUpdate === "state_update").map((u) => u.state);
      expect(states).toEqual(["running", "idle", "running", "idle"]);
    });
  });

  test("an aborted signal withdraws a pending prompt with -32800 and nothing is inserted", async () => {
    await withV2Agent(async (client, sessionId, updates) => {
      const { turn: first } = await startSlowTurn(client, sessionId);
      const controller = new AbortController();
      const inserted: string[] = [];
      const queued = client.prompt(sessionId, "never mind", {
        delivery: "queue",
        signal: controller.signal,
        onInserted: (id) => inserted.push(id),
      });
      await new Promise((r) => setTimeout(r, 5));
      controller.abort();
      const err = await queued.catch((e) => e);
      expect(err).toBeInstanceOf(AcpError);
      expect((err as AcpError).code).toBe(REQUEST_CANCELLED);
      expect(inserted).toEqual([]);

      expect((await first).text).toBe("step 1 of slow A. \n\nstep 2.");
      await new Promise((r) => setTimeout(r, 20));
      const userMessages = updates.filter((u) => u.sessionUpdate === "user_message");
      expect(userMessages.length).toBe(1);

      // Already aborted: rejected without sending
      const pre = await client
        .prompt(sessionId, "x", { delivery: "queue", signal: AbortSignal.abort() })
        .catch((e) => e);
      expect((pre as AcpError).code).toBe(REQUEST_CANCELLED);
    });
  });

  test("session/cancel stops the turn, a waiting steer starts the next turn", async () => {
    await withV2Agent(async (client, sessionId) => {
      const { turn: first } = await startSlowTurn(client, sessionId);
      const steer = client.prompt(sessionId, "stop and do this", { delivery: "steer" });
      await client.cancel(sessionId);
      const a = await first;
      expect(a.stopReason).toBe("cancelled");
      const s = await steer;
      expect(s.stopReason).toBe("end_turn");
      expect(s.text).toBe("v2 echo: stop and do this");
    });
  });

  test("an unadvertised delivery value is refused locally with -32602", async () => {
    const [c2t, a2t] = createMemoryTransportPair();
    const prompts: unknown[] = [];
    a2t.onMessage((msg) => {
      if (!("method" in msg) || !("id" in msg)) return;
      if (msg.method === "initialize") {
        void a2t.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: "queue-only", version: "1.0.0" },
            capabilities: { session: { prompt: { delivery: { queue: {}, steer: null } } } },
          },
        });
      } else if (msg.method === "session/prompt") {
        prompts.push(msg.params);
      }
    });
    using client = new AcpClient(c2t);
    const early = await client.prompt("s1", "hi", { delivery: "queue" }).catch((e) => e);
    expect((early as AcpError).code).toBe(-32602); // nothing advertised before initialize
    await client.initialize();
    expect(client.promptDelivery).toEqual(["queue"]);
    const err = await client.prompt("s1", "hi", { delivery: "steer" }).catch((e) => e);
    expect(err).toBeInstanceOf(AcpError);
    expect((err as AcpError).code).toBe(-32602);
    expect(prompts).toEqual([]);
  });
});

describe("prompt delivery in the BYOK agent and the session store", () => {
  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((r) => {
      open = r;
    });
    return { open, opened };
  }

  const textReply = (text: string) =>
    makeSseResponse([{ choices: [{ delta: { content: text }, finish_reason: "stop" }] }, "[DONE]"]);

  test("BYOK steers at the step boundary after the running tool call", async () => {
    const toolStarted = gate();
    const toolRelease = gate();
    const requests: { messages: { role: string; content: unknown }[] }[] = [];
    const mockFetch: FetchLike = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body ?? "{}")));
      if (requests.length === 1) {
        return makeSseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_1", type: "function", function: { name: "wait", arguments: "{}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
          "[DONE]",
        ]);
      }
      return textReply("Using the helper.");
    };
    const transport = createByokTransport({
      discoverModels: false,
      apiKey: "k",
      model: "m",
      fetch: mockFetch,
      tools: [
        {
          name: "wait",
          description: "waits",
          execute: async () => {
            toolStarted.open();
            await toolRelease.opened;
            return "done";
          },
        },
      ],
    });
    using client = new AcpClient(transport);
    await client.initialize();
    expect(client.promptDelivery).toEqual(["steer", "queue"]);
    const { sessionId } = await client.newSession();
    const states: string[] = [];
    client.onUpdate((n) => {
      if (n.update.sessionUpdate === "state_update") states.push(n.update.state);
    });

    const first = client.prompt(sessionId, "Fix the test");
    await toolStarted.opened;
    let insertedId = "";
    const steer = client.prompt(sessionId, "Use the retry helper", {
      delivery: "steer",
      onInserted: (id) => {
        insertedId = id;
      },
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(insertedId).toBe(""); // still pending while the tool runs
    toolRelease.open();
    const [a, b] = await Promise.all([first, steer]);

    expect(b.messageId).toBe(insertedId);
    expect(b.text).toBe("Using the helper.");
    expect(a.text).toBe("Using the helper.");
    expect(a.toolCalls.map((t) => t.toolCallId)).toEqual(["call_1"]);
    expect(b.toolCalls).toEqual([]);
    expect(states).toEqual(["running", "idle"]);
    // The steer went in after the tool result, before the second model request
    const roles = requests[1]!.messages.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "tool", "user"]);
    expect(requests[1]!.messages[3]!.content).toBe("Use the retry helper");
  });

  test("BYOK queues for its own turn, withdraws with -32800, and keeps pending prompts on cancel", async () => {
    const release = gate();
    let calls = 0;
    const mockFetch: FetchLike = async (_url, init) => {
      calls++;
      if (calls === 1) {
        await new Promise<void>((resolveWait, rejectWait) => {
          void release.opened.then(() => resolveWait());
          init?.signal?.addEventListener("abort", () =>
            rejectWait(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        });
        return textReply("first");
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages: { content: string }[] };
      return textReply(`echo ${body.messages.at(-1)!.content}`);
    };
    using client = new AcpClient(
      createByokTransport({ discoverModels: false, apiKey: "k", model: "m", fetch: mockFetch }),
    );
    await client.initialize();
    const { sessionId } = await client.newSession();

    const first = client.prompt(sessionId, "long task");
    await new Promise((r) => setTimeout(r, 5));
    const withdrawn = new AbortController();
    const dropped = client.prompt(sessionId, "never", { delivery: "queue", signal: withdrawn.signal });
    const queued = client.prompt(sessionId, "after", { delivery: "queue" });
    const steer = client.prompt(sessionId, "instead", { delivery: "steer" });
    withdrawn.abort();
    expect(((await dropped.catch((e) => e)) as AcpError).code).toBe(REQUEST_CANCELLED);

    // Cancel: the turn stops, the steer starts the next turn, the queued prompt follows
    await client.cancel(sessionId);
    expect((await first).stopReason).toBe("cancelled");
    expect((await steer).text).toBe("echo instead");
    expect((await queued).text).toBe("echo after");
    expect(calls).toBe(3);
  });

  test("AcpSessionStore shows pending messages, steers, queues, withdraws, steers by default, and keeps pending on cancel", async () => {
    const fixturePath = resolve(import.meta.dir, "fixtures/mock-stdio-agent-v2.mjs");
    const bridge = await startAcpBridge({ agentCommand: process.execPath, agentArgs: [fixturePath], port: 0 });
    try {
      using store = new AcpSessionStore({ createTransport: () => createWebSocketTransport(bridge.url) });
      await store.connect();
      expect(store.getSnapshot().promptDelivery).toEqual(["steer", "queue"]);

      const firstStep = new Promise<void>((r) => {
        const unsub = store.subscribe(() => {
          if (store.getSnapshot().messages.some((m) => m.text.startsWith("step 1"))) {
            unsub();
            r();
          }
        });
      });
      const first = store.send("slow A");
      await firstStep;
      expect(store.getSnapshot().status).toBe("streaming");

      const steer = store.send("use the helper", { delivery: "steer" });
      const queued = store.send("run the tests", { delivery: "queue" });
      const dropped = store.send("never mind", { delivery: "queue" });
      let snap = store.getSnapshot();
      expect(snap.pending.map((p) => [p.text, p.delivery])).toEqual([
        ["use the helper", "steer"],
        ["run the tests", "queue"],
        ["never mind", "queue"],
      ]);
      store.withdraw(snap.pending[2]!.id);
      await Promise.all([first, steer, queued, dropped]);

      snap = store.getSnapshot();
      expect(snap.status).toBe("ready");
      expect(snap.error).toBeNull();
      expect(snap.pending).toEqual([]);
      expect(snap.messages.map((m) => [m.role, m.text])).toEqual([
        ["user", "slow A"],
        ["assistant", "step 1 of slow A. "],
        ["user", "use the helper"],
        ["assistant", "[steered: use the helper] \n\nstep 2."],
        ["user", "run the tests"],
        ["assistant", "v2 echo: run the tests"],
      ]);
      expect(snap.messages[3]!.stopReason).toBe("end_turn");

      // Cancel keeps a pending steer: it starts the next turn
      const firstStep2 = new Promise<void>((r) => {
        const unsub = store.subscribe(() => {
          if (store.getSnapshot().messages.some((m) => m.text.startsWith("step 1 of slow B"))) {
            unsub();
            r();
          }
        });
      });
      const second = store.send("slow B");
      await firstStep2;
      // Without delivery a message sent while the agent works steers (the agent can steer)
      const steer2 = store.send("do this now");
      expect(store.getSnapshot().pending.map((p) => p.delivery)).toEqual(["steer"]);
      await store.cancel();
      expect(store.getSnapshot().pending.length).toBe(1);
      await Promise.all([second, steer2]);
      snap = store.getSnapshot();
      expect(snap.messages.slice(-4).map((m) => [m.role, m.text, m.stopReason])).toEqual([
        ["user", "slow B", undefined],
        ["assistant", "step 1 of slow B. ", "cancelled"],
        ["user", "do this now", undefined],
        ["assistant", "v2 echo: do this now", "end_turn"],
      ]);
      expect(snap.status).toBe("ready");
    } finally {
      await bridge.close();
    }
  });
});

describe("prompt delivery review fixes", () => {
  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((r) => {
      open = r;
    });
    return { open, opened };
  }
  const textReply = (text: string) =>
    makeSseResponse([{ choices: [{ delta: { content: text }, finish_reason: "stop" }] }, "[DONE]"]);
  const toolCallReply = (id: string) =>
    makeSseResponse([
      {
        choices: [
          {
            delta: { tool_calls: [{ index: 0, id, type: "function", function: { name: "wait", arguments: "{}" } }] },
            finish_reason: "tool_calls",
          },
        ],
      },
      "[DONE]",
    ]);
  /** A fetch that hangs until aborted. */
  const hangingFetch = (_url: string, init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      );
    });
  const waitFor = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(cond()).toBe(true);
  };

  test("1: an error of a send from before reset() never flips a later clean turn to error", async () => {
    let calls = 0;
    const mockFetch: FetchLike = (url, init) =>
      ++calls === 1 ? hangingFetch(String(url), init) : Promise.resolve(textReply("fine"));
    using store = new AcpSessionStore({
      createTransport: () =>
        createByokTransport({ discoverModels: false, quota: false, apiKey: "k", model: "m", fetch: mockFetch }),
    });
    const stale = store.send("hangs");
    await waitFor(() => calls === 1);
    store.reset();
    await stale;
    await store.send("works");
    const snap = store.getSnapshot();
    expect(snap.error).toBeNull();
    expect(snap.status).toBe("ready");
    expect(snap.messages.map((m) => m.text)).toEqual(["works", "fine"]);
  });

  test("2: pending entries leave by their own response, not by matching text", async () => {
    const fixturePath = resolve(import.meta.dir, "fixtures/mock-stdio-agent-v2.mjs");
    const bridge = await startAcpBridge({ agentCommand: process.execPath, agentArgs: [fixturePath], port: 0 });
    try {
      using store = new AcpSessionStore({ createTransport: () => createWebSocketTransport(bridge.url) });
      await store.connect();
      const first = store.send("slow A");
      await waitFor(() => store.getSnapshot().messages.some((m) => m.text.startsWith("step 1")));
      // Once the steer is answered (its "step 2." follows the response), only the queued one waits
      let pendingAtStep2: (string | null)[] | null = null;
      const unsub = store.subscribe(() => {
        const snap = store.getSnapshot();
        if (pendingAtStep2 === null && snap.messages.some((m) => m.text.endsWith("step 2."))) {
          pendingAtStep2 = snap.pending.map((p) => p.delivery);
        }
      });
      const queued = store.send("same", { delivery: "queue" });
      const steer = store.send("same", { delivery: "steer" });
      await Promise.all([first, queued, steer]);
      unsub();
      expect(pendingAtStep2 as (string | null)[] | null).toEqual(["queue"]);
      expect(store.getSnapshot().pending).toEqual([]);
    } finally {
      await bridge.close();
    }
  });

  test("3: a send interrupted by reset() during connect never reaches the new session", async () => {
    const prompts: string[] = [];
    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages: { content: string }[] };
      prompts.push(body.messages.at(-1)!.content);
      return textReply("ok");
    };
    using store = new AcpSessionStore({
      createTransport: () =>
        createByokTransport({ discoverModels: false, quota: false, apiKey: "k", model: "m", fetch: mockFetch }),
    });
    const stale = store.send("old");
    store.reset();
    await store.send("new");
    await stale;
    expect(prompts).toEqual(["new"]);
    const snap = store.getSnapshot();
    expect(snap.status).toBe("ready");
    expect(snap.error).toBeNull();
    expect(snap.messages.map((m) => m.text)).toEqual(["new", "ok"]);
  });

  test("4: BYOK session/close starts no new turn for a prompt arriving while it closes", async () => {
    let calls = 0;
    const mockFetch: FetchLike = (url, init) => {
      calls++;
      return hangingFetch(String(url), init);
    };
    using client = new AcpClient(
      createByokTransport({ discoverModels: false, apiKey: "k", model: "m", fetch: mockFetch }),
    );
    await client.initialize();
    const { sessionId } = await client.newSession();
    const first = client.prompt(sessionId, "work").catch((e) => e);
    await waitFor(() => calls === 1);
    const closed = client.closeSession(sessionId);
    const late = await client.prompt(sessionId, "late", { delivery: "queue" }).catch((e) => e);
    await closed;
    await new Promise((r) => setTimeout(r, 20));
    expect((late as AcpError).code).toBe(-32002);
    expect(calls).toBe(1);
    void first;
  });

  test("5: aborting while the transport gets ready never sends session/prompt", async () => {
    const [c2t, a2t] = createMemoryTransportPair();
    const seen: string[] = [];
    a2t.onMessage((msg) => {
      if (!("method" in msg)) return;
      seen.push(msg.method);
      if (msg.method === "initialize" && "id" in msg) {
        void a2t.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: "q", version: "1" },
            capabilities: { session: { prompt: { delivery: { queue: {} } } } },
          },
        });
      }
    });
    let release!: () => void;
    const transport = { ...c2t, ready: Promise.resolve() as Promise<void> };
    using client = new AcpClient(transport);
    await client.initialize();
    transport.ready = new Promise<void>((r) => {
      release = r;
    });
    const ctl = new AbortController();
    const p = client.prompt("s1", "x", { delivery: "queue", signal: ctl.signal }).catch((e) => e);
    ctl.abort();
    release();
    expect(((await p) as AcpError).code).toBe(REQUEST_CANCELLED);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual(["initialize"]);
  });

  test("6: a send while the first connect runs is treated as sent to a working agent", async () => {
    const release = gate();
    let calls = 0;
    const mockFetch: FetchLike = async () => {
      if (++calls === 1) await release.opened;
      return textReply(`reply ${calls}`);
    };
    using store = new AcpSessionStore({
      createTransport: () =>
        createByokTransport({ discoverModels: false, quota: false, apiKey: "k", model: "m", fetch: mockFetch }),
    });
    const first = store.send("first");
    expect(store.getSnapshot().status).toBe("connecting");
    const second = store.send("second");
    await waitFor(() => store.getSnapshot().pending.some((p) => p.delivery === "steer"));
    release.open();
    await Promise.all([first, second]);
    const snap = store.getSnapshot();
    expect(snap.messages.map((m) => [m.role, m.text, m.stopReason])).toEqual([
      ["user", "first", undefined],
      ["assistant", "reply 1", "end_turn"], // not cancelled: "second" did not interrupt it
      ["user", "second", undefined], // no safe point in a turn without tools: it starts the next turn
      ["assistant", "reply 2", "end_turn"],
    ]);
  });

  test("7: a queued prompt waiting through several turns still resolves its own turn", async () => {
    const fixturePath = resolve(import.meta.dir, "fixtures/mock-stdio-agent-v2.mjs");
    const bridge = await startAcpBridge({ agentCommand: process.execPath, agentArgs: [fixturePath], port: 0 });
    try {
      using client = new AcpClient(createWebSocketTransport(bridge.url));
      await client.initialize();
      const { sessionId } = await client.newSession();
      let started!: () => void;
      const firstStep = new Promise<void>((r) => {
        started = r;
      });
      const first = client.prompt(sessionId, "slow A", {
        onUpdate: (u) => {
          if (u.sessionUpdate === "agent_message_chunk") started();
        },
      });
      await firstStep;
      const q1 = client.prompt(sessionId, "slow Q1", { delivery: "queue" });
      const q2 = client.prompt(sessionId, "last", { delivery: "queue" });
      const [, r1, r2] = await Promise.all([first, q1, q2]);
      expect(r1.text).toBe("step 1 of slow Q1. \n\nstep 2.");
      expect(r2.text).toBe("v2 echo: last");
    } finally {
      await bridge.close();
    }
  });

  test("8: a transport that throws synchronously rejects the request", async () => {
    const [c2t] = createMemoryTransportPair();
    c2t.close();
    using client = new AcpClient(c2t);
    const err = await client.request("anything").catch((e) => e);
    expect(String(err)).toContain("closed");
    const err2 = await client.prompt("s1", "x").catch((e) => e);
    expect(String(err2)).toContain("closed");
  });

  test("9: steers inserted together leave no empty assistant message between them", async () => {
    const toolStarted = gate();
    const toolRelease = gate();
    let calls = 0;
    const mockFetch: FetchLike = async () => (++calls === 1 ? toolCallReply("call_1") : textReply("done"));
    using store = new AcpSessionStore({
      createTransport: () =>
        createByokTransport({
          discoverModels: false,
          quota: false, // counts model calls
          apiKey: "k",
          model: "m",
          fetch: mockFetch,
          tools: [
            {
              name: "wait",
              description: "waits",
              execute: async () => {
                toolStarted.open();
                await toolRelease.opened;
                return "ok";
              },
            },
          ],
        }),
    });
    const first = store.send("go");
    await toolStarted.opened;
    const s1 = store.send("one", { delivery: "steer" });
    const s2 = store.send("two", { delivery: "steer" });
    await waitFor(() => store.getSnapshot().pending.length === 2);
    toolRelease.open();
    await Promise.all([first, s1, s2]);
    expect(store.getSnapshot().messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "go"],
      ["assistant", ""],
      ["user", "one"],
      ["user", "two"],
      ["assistant", "done"],
    ]);
    expect(store.getSnapshot().messages[1]!.toolCalls.length).toBe(1);
  });

  test("10a: closing the agent's transport drops waiting prompts (no model call for them)", async () => {
    const release = gate();
    let calls = 0;
    const mockFetch: FetchLike = async () => {
      calls++;
      await release.opened;
      return textReply("first");
    };
    const [c2t, a2t] = createMemoryTransportPair();
    const agent = new ByokAcpAgent({ discoverModels: false, apiKey: "k", model: "m", fetch: mockFetch });
    agent.attach(a2t);
    const client = new AcpClient(c2t);
    await client.initialize();
    const { sessionId } = await client.newSession();
    const first = client.prompt(sessionId, "work").catch((e) => e);
    await waitFor(() => calls === 1);
    const queued = client.prompt(sessionId, "later", { delivery: "queue" }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 5));
    c2t.close(); // the raw connection closes; the agent was never detached
    release.open();
    await Promise.all([first, queued]);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
  });

  test("10b: several steers in a row reach Anthropic as one user turn", async () => {
    const toolStarted = gate();
    const toolRelease = gate();
    const bodies: { messages: { role: string; content: unknown[] }[] }[] = [];
    const mockFetch: FetchLike = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            content: [{ type: "tool_use", id: "tu_1", name: "wait", input: {} }],
            stop_reason: "tool_use",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    using client = new AcpClient(
      createByokTransport({
        discoverModels: false,
        provider: "anthropic",
        apiKey: "k",
        model: "m",
        fetch: mockFetch,
        tools: [
          {
            name: "wait",
            description: "waits",
            execute: async () => {
              toolStarted.open();
              await toolRelease.opened;
              return "ok";
            },
          },
        ],
      }),
    );
    await client.initialize();
    const { sessionId } = await client.newSession();
    const first = client.prompt(sessionId, "go");
    await toolStarted.opened;
    const s1 = client.prompt(sessionId, "one", { delivery: "steer" });
    const s2 = client.prompt(sessionId, "two", { delivery: "steer" });
    await new Promise((r) => setTimeout(r, 5));
    toolRelease.open();
    await Promise.all([first, s1, s2]);
    const roles = bodies[1]!.messages.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "user"]);
    expect(bodies[1]!.messages[2]!.content.length).toBe(3); // tool_result, "one", "two"
  });

  test("11a: disposing the client aborts a running model request and starts no queued turn", async () => {
    const signals: AbortSignal[] = [];
    const mockFetch: FetchLike = (url, init) => {
      signals.push(init!.signal!);
      return hangingFetch(String(url), init);
    };
    const client = new AcpClient(
      createByokTransport({ discoverModels: false, apiKey: "k", model: "m", fetch: mockFetch }),
    );
    await client.initialize();
    const { sessionId } = await client.newSession();
    const first = client.prompt(sessionId, "work").catch((e) => e);
    await waitFor(() => signals.length === 1);
    const queued = client.prompt(sessionId, "later", { delivery: "queue" }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 5));
    client.dispose();
    expect(signals[0]!.aborted).toBe(true);
    expect(String(await first)).toContain("disposed");
    expect(String(await queued)).toContain("disposed");
    await new Promise((r) => setTimeout(r, 20));
    expect(signals.length).toBe(1);
  });

  test("11b: resetting the store while a tool runs aborts it and makes no further model call", async () => {
    const toolStarted = gate();
    const toolRelease = gate();
    let calls = 0;
    let toolSignal: AbortSignal | undefined;
    using store = new AcpSessionStore({
      createTransport: () =>
        createByokTransport({
          discoverModels: false,
          quota: false, // counts model calls
          apiKey: "k",
          model: "m",
          fetch: async () => toolCallReply(`call_${++calls}`),
          tools: [
            {
              name: "wait",
              execute: async (_args, ctx) => {
                toolSignal = ctx?.signal;
                toolStarted.open();
                await toolRelease.opened;
                return "ok";
              },
            },
          ],
        }),
    });
    const sent = store.send("go").catch(() => {});
    await toolStarted.opened;
    store.reset();
    expect(toolSignal!.aborted).toBe(true);
    toolRelease.open();
    await sent;
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
  });
});

describe("Session options (`session/options`, initial `configOptions`)", () => {
  type Rpc = Record<string, unknown>;

  /** A v2 agent with a `model` option that logs what it gets; `options`: advertise the capability. */
  function createOptionsAgent(opts: { options: boolean }) {
    const [clientTransport, agentTransport] = createMemoryTransportPair();
    const seen: { method: string; params: Rpc }[] = [];
    let model = "m1";
    const configOptions = () => [
      {
        configId: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: model,
        options: [
          { value: "m1", name: "M1" },
          { value: "m2", name: "M2" },
        ],
      },
    ];
    const apply = (entries: unknown) => {
      for (const entry of (entries ?? []) as Rpc[]) {
        if (entry.configId === "model" && (entry.value === "m1" || entry.value === "m2")) model = entry.value;
      }
    };
    agentTransport.onMessage((raw) => {
      const msg = raw as unknown as { id?: number; method?: string; params?: Rpc };
      if (msg.id === undefined || !msg.method) return;
      const params = msg.params ?? {};
      seen.push({ method: msg.method, params });
      const reply = (result: unknown) =>
        void agentTransport.send({ jsonrpc: "2.0", id: msg.id!, result } as JsonRpcMessage);
      const fail = (code: number, message: string) =>
        void agentTransport.send({ jsonrpc: "2.0", id: msg.id!, error: { code, message } } as JsonRpcMessage);
      switch (msg.method) {
        case "initialize":
          return reply({
            protocolVersion: 2,
            info: { name: "options-agent", version: "1.0.0" },
            capabilities: { session: opts.options ? { options: {} } : {} },
          });
        case "session/options":
          return reply({ configOptions: configOptions(), availableCommands: [] });
        case "session/new":
          apply(params.configOptions);
          return reply({ sessionId: "s1", configOptions: configOptions() });
        case "session/resume":
          apply(params.configOptions);
          return reply({ configOptions: configOptions() });
        case "session/set_config_option":
          if (params.configId !== "model") return fail(-32602, `Unknown option "${String(params.configId)}"`);
          if (params.value === "broken") return fail(-32603, "Internal error");
          apply([params]);
          return reply({ configOptions: configOptions() });
        default:
          return fail(-32601, `Method not found: ${msg.method}`);
      }
    });
    const sent = (method: string) => seen.filter((s) => s.method === method).map((s) => s.params);
    return { clientTransport, sent };
  }

  test("an agent with the capability: session/options is asked, initial values go with the setup request", async () => {
    const { clientTransport, sent } = createOptionsAgent({ options: true });
    using client = new AcpClient(clientTransport);
    expect(client.supportsSessionOptions).toBe(false); // before initialize
    await client.initialize();
    expect(client.supportsSessionOptions).toBe(true);

    const options = await client.sessionOptions({ cwd: "/work", additionalDirectories: ["/lib"] });
    expect(sent("session/options")).toEqual([{ cwd: "/work", additionalDirectories: ["/lib"] }]);
    expect(options.configOptions?.[0]?.currentValue).toBe("m1");
    expect(sent("session/new")).toHaveLength(0);

    await client.sessionOptions({ sessionId: "s1" });
    expect(sent("session/options")[1]).toEqual({ cwd: "/", sessionId: "s1" });
    await expect(client.sessionOptions({ cwd: "relative" })).rejects.toMatchObject({ code: -32602 });

    const entry = { configId: "model", type: "id", value: "m2" } as const;
    const session = await client.newSession({ cwd: "/work", configOptions: [entry] });
    expect(sent("session/new")[0]?.configOptions).toEqual([entry]);
    expect(session.configOptions?.[0]?.currentValue).toBe("m2");

    const back = { configId: "model", type: "id", value: "m1" } as const;
    const resumed = await client.resumeSession({ sessionId: "s1", cwd: "/work", configOptions: [back] });
    expect(sent("session/resume")[0]?.configOptions).toEqual([back]);
    expect(resumed.configOptions?.[0]?.currentValue).toBe("m1");
    expect(sent("session/set_config_option")).toHaveLength(0);
  });

  test("an agent without the capability: nothing is sent with setup, the values are set one by one", async () => {
    const { clientTransport, sent } = createOptionsAgent({ options: false });
    using client = new AcpClient(clientTransport);
    await client.initialize();
    expect(client.supportsSessionOptions).toBe(false);
    await expect(client.sessionOptions()).rejects.toMatchObject({ code: -32601 });
    expect(sent("session/options")).toHaveLength(0);

    const session = await client.newSession({
      cwd: "/work",
      configOptions: [
        { configId: "nope", type: "id", value: "x" }, // refused (-32602): skipped
        { configId: "model", type: "id", value: "m2", _meta: { why: "test" } },
      ],
    });
    expect(sent("session/new")[0]).not.toHaveProperty("configOptions");
    expect(sent("session/set_config_option")).toEqual([
      { sessionId: "s1", configId: "nope", type: "id", value: "x" },
      { sessionId: "s1", configId: "model", type: "id", value: "m2", _meta: { why: "test" } },
    ]);
    expect(session.sessionId).toBe("s1");
    expect(session.configOptions?.[0]?.currentValue).toBe("m2");

    const resumed = await client.resumeSession({
      sessionId: "s1",
      cwd: "/work",
      configOptions: [{ configId: "model", type: "id", value: "m1" }],
    });
    expect(sent("session/resume")[0]).not.toHaveProperty("configOptions");
    expect(resumed.configOptions?.[0]?.currentValue).toBe("m1");

    // No entries: nothing but the setup request. Another failure than a refused value is not hidden.
    const before = sent("session/set_config_option").length;
    await client.newSession({ cwd: "/work", configOptions: [] });
    await client.newSession({ cwd: "/work" });
    expect(sent("session/set_config_option")).toHaveLength(before);
    await expect(
      client.newSession({ cwd: "/work", configOptions: [{ configId: "model", type: "id", value: "broken" }] }),
    ).rejects.toMatchObject({ code: -32603 });
  });

  test("two initial values for one option are refused before anything is sent", async () => {
    for (const options of [true, false]) {
      const { clientTransport, sent } = createOptionsAgent({ options });
      using client = new AcpClient(clientTransport);
      await client.initialize();
      const twice = [
        { configId: "model", type: "id", value: "m1" },
        { configId: "model", type: "id", value: "m2" },
      ] as const;
      await expect(client.newSession({ configOptions: [...twice] })).rejects.toMatchObject({ code: -32602 });
      await expect(client.resumeSession({ sessionId: "s1", configOptions: [...twice] })).rejects.toMatchObject({
        code: -32602,
      });
      expect(sent("session/new")).toHaveLength(0);
      expect(sent("session/resume")).toHaveLength(0);
    }
  });

  test("the BYOK agent advertises the capability, answers session/options and takes initial values", async () => {
    const transport = createByokTransport({
      discoverModels: false,
      apiKey: "test-key",
      model: "model-a",
      availableModels: [{ id: "model-a" }, { id: "model-b" }],
      fetch: async () => makeSseResponse(["[DONE]"]),
    });
    using client = new AcpClient(transport);
    const updates: SessionUpdate[] = [];
    client.onUpdate((notification) => updates.push(notification.update));
    const init = await client.initialize();
    expect(init.capabilities?.session?.options).toEqual({});

    const fresh = await client.sessionOptions();
    expect(fresh.configOptions?.[0]).toMatchObject({ configId: "model", currentValue: "model-a" });
    expect((await client.listSessions()).sessions).toHaveLength(0); // no session was made

    const session = await client.newSession({
      configOptions: [
        { configId: "unknown", type: "id", value: "x" }, // ignored
        { configId: "model", type: "id", value: "model-b" },
      ],
    });
    expect(session.configOptions?.[0]?.currentValue).toBe("model-b");
    const forSession = await client.sessionOptions({ sessionId: session.sessionId });
    expect(forSession.configOptions?.[0]?.currentValue).toBe("model-b");

    const resumed = await client.resumeSession({
      sessionId: session.sessionId,
      configOptions: [{ configId: "model", type: "id", value: "model-a" }],
    });
    expect(resumed.configOptions?.[0]?.currentValue).toBe("model-a");
    // Initial values are reported in the responses, not as `config_option_update`s.
    expect(updates.some((u) => u.sessionUpdate === "config_option_update")).toBe(false);

    await expect(client.sessionOptions({ sessionId: "missing" })).rejects.toMatchObject({ code: -32002 });
    // Past the client's own check: the agent refuses malformed and repeated entries itself.
    const twice = [
      { configId: "model", type: "id", value: "model-a" },
      { configId: "model", type: "id", value: "model-b" },
    ];
    await expect(client.request("session/new", { cwd: "/", configOptions: twice })).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      client.request("session/resume", { sessionId: session.sessionId, cwd: "/", configOptions: [{}] }),
    ).rejects.toMatchObject({ code: -32602 });
    expect((await client.listSessions()).sessions).toHaveLength(1);
  });
});

describe("BYOK: embedded PDFs", () => {
  const pdf: ContentBlock = {
    type: "resource",
    resource: { uri: "attachment:///Plan%20EG.pdf", mimeType: "application/pdf", blob: "JVBERi0=" },
  };
  const ask: ContentBlock[] = [{ type: "text", text: "Read it" }, pdf];
  const refused = () => new Response(JSON.stringify({ error: { message: "no files here" } }), { status: 400 });

  /** The user messages of the first request, as each provider gets them. */
  async function sent(provider: "openai" | "anthropic" | "gemini") {
    const bodies: Record<string, unknown>[] = [];
    const fetch: FetchLike = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return refused();
    };
    using client = new AcpClient(
      createByokTransport({ discoverModels: false, provider, apiKey: "k", model: "m", fetch }),
    );
    await client.initialize();
    const { sessionId } = await client.newSession();
    await expect(client.prompt(sessionId, ask)).rejects.toThrow("no files here");
    await expect(client.prompt(sessionId, "And now?")).rejects.toThrow("no files here");
    return bodies.map((body) => JSON.stringify(body.messages ?? body.contents));
  }

  test("go to each provider as a file, and once refused stay out of later requests", async () => {
    const expected = {
      openai: '{"type":"file","file":{"filename":"Plan EG.pdf","file_data":"data:application/pdf;base64,JVBERi0="}}',
      anthropic:
        '{"type":"document","source":{"type":"base64","media_type":"application/pdf","data":"JVBERi0="},"title":"Plan EG.pdf"}',
      gemini: '{"inlineData":{"mimeType":"application/pdf","data":"JVBERi0="}}',
    };
    for (const provider of ["openai", "anthropic", "gemini"] as const) {
      const [first, second] = await sent(provider);
      expect(first).toContain(expected[provider]);
      expect(second).not.toContain("JVBERi0=");
      expect(second).toContain("[File Plan EG.pdf: the model did not take it]");
    }
  });

  test("that were answered stay when a later message fails", async () => {
    const bodies: string[] = [];
    const fetch: FetchLike = async (_url, init) => {
      bodies.push(String(init?.body));
      if (bodies.length === 2) return refused();
      return makeSseResponse([{ choices: [{ delta: { content: "Read." }, finish_reason: "stop" }] }, "[DONE]"]);
    };
    using client = new AcpClient(createByokTransport({ discoverModels: false, apiKey: "k", model: "m", fetch }));
    await client.initialize();
    const { sessionId } = await client.newSession();
    const nameless = { uri: "data:application/pdf;base64,JVBERi0=", mimeType: "application/pdf", blob: "JVBE\nRi0=" };
    await client.prompt(sessionId, [{ type: "resource", resource: nameless }]);
    await expect(client.prompt(sessionId, "Fails")).rejects.toThrow("no files here");
    await client.prompt(sessionId, "Again");
    const file = '{"filename":"document.pdf","file_data":"data:application/pdf;base64,JVBERi0="}';
    for (const body of bodies) expect(body).toContain(file);
  });

  test("ByokAcpAgent cancels the SSE response stream on early inline provider errors for all providers", async () => {
    const cases: { provider: "openai" | "anthropic" | "gemini"; model: string; payload: string }[] = [
      { provider: "openai", model: "gpt-4.1", payload: JSON.stringify({ error: { code: 500, message: "boom" } }) },
      {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        payload: JSON.stringify({ type: "error", error: { type: "api_error", message: "boom" } }),
      },
      {
        provider: "gemini",
        model: "gemini-2.5-flash",
        payload: JSON.stringify({ error: { code: 500, message: "boom" } }),
      },
    ];

    for (const { provider, model, payload } of cases) {
      let streamCancelled = false;
      const transport = createByokTransport({
        provider,
        apiKey: "test",
        model,
        discoverModels: false,
        fetch: async () => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`data: ${payload}\n\n`));
            },
            cancel() {
              streamCancelled = true;
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        },
      });

      using client = new AcpClient(transport);
      await client.initialize();
      const { sessionId } = await client.newSession();
      await expect(client.prompt(sessionId, "hi")).rejects.toThrow("boom");
      expect(streamCancelled).toBe(true);
    }
  });
});
