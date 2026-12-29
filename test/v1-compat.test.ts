import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  AcpError,
  AcpSessionStore,
  approveAllPermissions,
  createMemoryTransportPair,
  findModelOption,
  formatRpcErrorDetail,
  isV1InitializeResult,
  toV1ClientCapabilities,
  PROTOCOL_VERSION,
  type AcpTransport,
  type JsonRpcMessage,
  type McpHandlerLike,
  type QuotaStatusResponse,
  type RequestPermissionRequest,
  type SessionUpdate,
} from "../src/index.js";

type RpcMsg = Record<string, unknown>;

interface V1MockOptions {
  protocolVersion?: number;
  supportsClose?: boolean;
  antigravitySystemPrompt?: boolean;
  nativeSystemPrompt?: boolean;
  mcpAcp?: boolean;
  /** Advertise `quota` and `auth.status` (+ v1-only `auth.logout`) and answer `quota/status`. */
  quota?: boolean;
  /** Emulate native v1 configOptions (using `id` instead of `configId`). */
  nativeConfigOptions?: boolean;
  /** Advertise `sessionCapabilities.options` and answer `session/options`. */
  sessionOptions?: boolean;
  onPrompt?: (
    params: RpcMsg,
    notify: (method: string, params: RpcMsg) => void,
    requestClient: (method: string, params: RpcMsg) => Promise<RpcMsg>,
  ) => Promise<RpcMsg | { __error: { code: number; message: string; data?: unknown } }>;
}

interface V1MockLog {
  methods: string[];
  news: RpcMsg[];
  resumes: RpcMsg[];
  options: RpcMsg[];
  setConfigOptions: RpcMsg[];
  setModels: RpcMsg[];
  setModes: RpcMsg[];
  closes: RpcMsg[];
  clientResponses: RpcMsg[];
  initializes: RpcMsg[];
}

function createV1Agent(opts: V1MockOptions = {}) {
  const [clientTransport, agentTransport] = createMemoryTransportPair();
  const log: V1MockLog = {
    methods: [],
    news: [],
    resumes: [],
    options: [],
    setConfigOptions: [],
    setModels: [],
    setModes: [],
    closes: [],
    clientResponses: [],
    initializes: [],
  };

  let currentModel = "gemini-4-neon";
  let currentMode = "default";
  let currentThought = "high";
  let agentReqId = 1000;
  const pendingClientReqs = new Map<number, (msg: RpcMsg) => void>();

  const makeNativeConfigOptions = () => [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: currentThought,
      options:
        currentModel === "gemini-4-neon"
          ? [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "Extra" },
            ]
          : [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: currentMode,
      options: [
        { value: "default", name: "Default" },
        { value: "plan", name: "Plan" },
      ],
    },
  ];

  const emit = (msg: RpcMsg) => {
    void agentTransport.send(msg as unknown as JsonRpcMessage);
  };
  const notify = (method: string, params: RpcMsg) => emit({ jsonrpc: "2.0", method, params });
  const requestClient = (method: string, params: RpcMsg) =>
    new Promise<RpcMsg>((resolve) => {
      const id = agentReqId++;
      pendingClientReqs.set(id, resolve);
      emit({ jsonrpc: "2.0", id, method, params });
    });

  agentTransport.onMessage((raw) => {
    void (async () => {
      const msg = raw as unknown as RpcMsg;
      if (typeof msg.id === "number" && !msg.method && pendingClientReqs.has(msg.id)) {
        const resolve = pendingClientReqs.get(msg.id)!;
        pendingClientReqs.delete(msg.id);
        log.clientResponses.push(msg);
        resolve(msg);
        return;
      }

      const method = String(msg.method ?? "");
      const params = (msg.params ?? {}) as RpcMsg;
      log.methods.push(method);

      if (method === "initialize") {
        log.initializes.push(params);
        emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: opts.protocolVersion ?? 1,
            agentInfo: { name: "Fake v1 Agent", version: "1.5.24" },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true, audio: false, embeddedContext: true },
              mcpCapabilities: {
                http: true,
                ...(opts.mcpAcp ? { acp: true } : {}),
              },
              sessionCapabilities: {
                resume: {},
                ...(opts.supportsClose ? { close: {} } : {}),
                ...(opts.nativeSystemPrompt ? { systemPrompt: {} } : {}),
                ...(opts.sessionOptions ? { options: {} } : {}),
              },
              ...(opts.quota ? { quota: {}, auth: { status: {}, logout: {} } } : {}),
              ...(opts.antigravitySystemPrompt ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {}),
            },
            authMethods: [{ id: "oauth-personal", name: "Google", description: "OAuth" }],
          },
        });
        return;
      }

      if (method === "session/new") {
        log.news.push(params);
        emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: opts.nativeConfigOptions
            ? {
                sessionId: "v1-sess-1",
                configOptions: makeNativeConfigOptions(),
                availableCommands: [
                  {
                    name: "review",
                    description: "Review code",
                    input: { hint: "file" },
                  },
                ],
              }
            : {
                sessionId: "v1-sess-1",
                models: {
                  currentModelId: currentModel,
                  availableModels: [
                    { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
                    { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
                  ],
                },
                modes: {
                  currentModeId: currentMode,
                  availableModes: [
                    { id: "default", name: "Default" },
                    { id: "plan", name: "Plan" },
                  ],
                },
              },
        });
        return;
      }

      if (method === "session/options" && opts.sessionOptions) {
        log.options.push(params);
        emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: opts.nativeConfigOptions
            ? { configOptions: makeNativeConfigOptions() }
            : {
                modes: {
                  currentModeId: currentMode,
                  availableModes: [
                    { id: "default", name: "Default" },
                    { id: "plan", name: "Plan" },
                  ],
                },
              },
        });
        return;
      }

      if (method === "session/resume") {
        log.resumes.push(params);
        emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            configOptions: opts.nativeConfigOptions ? makeNativeConfigOptions() : undefined,
          },
        });
        return;
      }

      if (method === "session/set_config_option") {
        log.setConfigOptions.push(params);
        if (params.configId === "model") currentModel = String(params.value);
        if (params.configId === "mode") currentMode = String(params.value);
        if (params.configId === "thought_level") currentThought = String(params.value);
        emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: { configOptions: makeNativeConfigOptions() },
        });
        return;
      }

      if (method === "session/set_model") {
        log.setModels.push(params);
        currentModel = String(params.modelId);
        emit({ jsonrpc: "2.0", id: msg.id, result: {} });
        return;
      }

      if (method === "session/set_mode") {
        log.setModes.push(params);
        currentMode = String(params.modeId);
        emit({ jsonrpc: "2.0", id: msg.id, result: {} });
        return;
      }

      if (method === "quota/status" && opts.quota) {
        emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            pools: [
              {
                poolId: "plan",
                label: "Plan usage",
                state: "available",
                meters: [{ meterId: "5h", usedPercent: 42, window: "PT5H", status: "ok" }],
              },
            ],
          },
        });
        return;
      }

      if (method === "session/close") {
        log.closes.push(params);
        emit({ jsonrpc: "2.0", id: msg.id, result: {} });
        return;
      }

      if (method === "session/prompt") {
        const outcome = opts.onPrompt ? await opts.onPrompt(params, notify, requestClient) : { stopReason: "end_turn" };
        if ("__error" in outcome && outcome.__error) {
          emit({ jsonrpc: "2.0", id: msg.id, error: outcome.__error });
        } else {
          emit({ jsonrpc: "2.0", id: msg.id, result: outcome });
        }
        return;
      }

      if (msg.id !== undefined) {
        emit({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    })();
  });

  return { clientTransport, agentTransport, log };
}

describe("ACP v1 helpers", () => {
  test("detects standard v1 and v1-shaped responses claiming v2", () => {
    expect(isV1InitializeResult({ protocolVersion: 1, agentInfo: { name: "agy" } })).toBe(true);
    expect(
      isV1InitializeResult({
        protocolVersion: 2,
        agentInfo: { name: "antigravity-acp", version: "1.5.2" },
        agentCapabilities: {},
      }),
    ).toBe(true);
    expect(
      isV1InitializeResult({
        protocolVersion: 2,
        info: { name: "claude-agent-acp", version: "0.24.0" },
        capabilities: {},
      }),
    ).toBe(false);
    expect(isV1InitializeResult({ protocolVersion: 3, info: { name: "future" } })).toBe(false);
  });

  test("extracts details from JSON-RPC error data cleanly", () => {
    expect(formatRpcErrorDetail("Internal error", { details: "OAuth token expired" })).toBe(
      "Internal error: OAuth token expired",
    );
    expect(formatRpcErrorDetail("Internal error", "Rate limit exceeded")).toBe("Internal error: Rate limit exceeded");
    expect(formatRpcErrorDetail("Auth required", { message: "Auth required" })).toBe("Auth required");
    expect(formatRpcErrorDetail("Internal error", undefined)).toBe("Internal error");
  });
});

describe("ACP v1 compatibility transport", () => {
  test("normalizes native v1 configOptions, strips v2 type discriminator, and forwards session/close", async () => {
    const { clientTransport, log } = createV1Agent({
      protocolVersion: 1,
      supportsClose: true,
      nativeConfigOptions: true,
    });

    using client = new AcpClient(clientTransport);
    const init = await client.initialize();
    expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(init.info.name).toBe("Fake v1 Agent");
    expect(init.info.version).toBe("1.5.24");
    // v1 boolean promptCapabilities/mcpCapabilities normalized to v2 capability objects
    expect(init.capabilities?.session?.prompt?.image).toEqual({});
    expect(init.capabilities?.session?.prompt?.audio).toBeUndefined();
    expect(init.capabilities?.session?.prompt?.embeddedContext).toEqual({});
    expect(init.capabilities?.session?.mcp?.http).toEqual({});
    expect(init.capabilities?.session?.mcp?.acp).toBeUndefined();
    expect(init.authMethods?.[0]?.methodId).toBe("oauth-personal");

    const session = await client.newSession();
    expect(session.sessionId).toBe("v1-sess-1");
    expect(session.configOptions?.map((o) => o.configId)).toEqual(["model", "thought_level", "mode"]);
    expect(session.availableCommands).toEqual([
      {
        type: "command",
        name: "review",
        description: "Review code",
        input: { type: "text", hint: "file" },
      },
    ]);

    // Switch model -> dynamic thought_level options update
    const updated = await client.setConfigOption(session.sessionId, "model", "claude-opus-5-5");
    expect(log.setConfigOptions[0]).not.toHaveProperty("type");
    expect(log.setConfigOptions[0]).toMatchObject({
      sessionId: "v1-sess-1",
      configId: "model",
      value: "claude-opus-5-5",
    });
    const opusThought = updated.configOptions.find((o) => o.configId === "thought_level");
    expect(opusThought?.type).toBe("select");
    if (opusThought?.type === "select") {
      expect(opusThought.options.map((o) => ("value" in o ? o.value : ""))).toEqual(["low", "high"]);
    }

    await client.closeSession(session.sessionId);
    expect(log.closes).toHaveLength(1);
  });

  test("synthesizes model/mode options from v1 models+modes (even when echoing v2) and short-circuits unsupported session/close", async () => {
    const { clientTransport, log } = createV1Agent({
      protocolVersion: 2, // v1-shaped server claiming 2
      supportsClose: false,
      nativeConfigOptions: false,
    });

    using client = new AcpClient(clientTransport);
    const init = await client.initialize();
    expect(init.info.name).toBe("Fake v1 Agent");

    const session = await client.newSession();
    const modelOpt = session.configOptions?.find((o) => o.category === "model");
    const modeOpt = session.configOptions?.find((o) => o.category === "mode");
    expect(modelOpt?.configId).toBe("__v1_model__");
    expect(modeOpt?.configId).toBe("__v1_mode__");

    const afterModel = await client.setConfigOption(session.sessionId, "__v1_model__", "claude-opus-5-5");
    expect(log.setModels).toEqual([{ sessionId: "v1-sess-1", modelId: "claude-opus-5-5" }]);
    expect(afterModel.configOptions.find((o) => o.configId === "__v1_model__")?.currentValue).toBe("claude-opus-5-5");

    const afterMode = await client.setConfigOption(session.sessionId, "__v1_mode__", "plan");
    expect(log.setModes).toEqual([{ sessionId: "v1-sess-1", modeId: "plan" }]);
    expect(afterMode.configOptions.find((o) => o.configId === "__v1_mode__")?.currentValue).toBe("plan");

    // session/close short-circuited because agent didn't advertise close
    await client.closeSession(session.sessionId);
    expect(log.closes).toHaveLength(0);
  });

  test("session/options: v1 config options and modes come back in v2's shape", async () => {
    const native = createV1Agent({ nativeConfigOptions: true, sessionOptions: true });
    using client = new AcpClient(native.clientTransport);
    await client.initialize();
    expect(client.supportsSessionOptions).toBe(true);

    const options = await client.sessionOptions({ cwd: "/work", sessionId: "v1-sess-1" });
    expect(native.log.options).toEqual([{ cwd: "/work", sessionId: "v1-sess-1" }]);
    expect(options.configOptions?.map((o) => o.configId)).toEqual(["model", "thought_level", "mode"]);
    expect(native.log.methods).not.toContain("session/new");

    const legacy = createV1Agent({ sessionOptions: true });
    using legacyClient = new AcpClient(legacy.clientTransport);
    await legacyClient.initialize();
    const fromModes = await legacyClient.sessionOptions();
    expect(legacy.log.options).toEqual([{ cwd: "/" }]);
    expect(fromModes.configOptions).toHaveLength(1);
    expect(fromModes.configOptions?.[0]).toMatchObject({
      configId: "__v1_mode__",
      category: "mode",
      currentValue: "default",
    });
  });

  test('initial configOptions for a v1 agent with the capability: no `type: "id"`, no made-up options', async () => {
    const { clientTransport, log } = createV1Agent({ nativeConfigOptions: true, sessionOptions: true });
    using client = new AcpClient(clientTransport);
    await client.initialize();

    await client.newSession({
      cwd: "/work",
      configOptions: [
        { configId: "model", type: "id", value: "claude-opus-5-5" },
        { configId: "__v1_mode__", type: "id", value: "plan" },
        { configId: "fast", type: "boolean", value: true },
      ],
    });
    expect(log.news[0]?.configOptions).toEqual([
      { configId: "model", value: "claude-opus-5-5" },
      { configId: "fast", type: "boolean", value: true },
    ]);
    expect(log.setConfigOptions).toHaveLength(0);

    await client.resumeSession({
      sessionId: "v1-sess-1",
      cwd: "/work",
      configOptions: [{ configId: "mode", type: "id", value: "plan" }],
    });
    expect(log.resumes[0]?.configOptions).toEqual([{ configId: "mode", value: "plan" }]);
  });

  test("a v1 agent with the capability but old-style modes: the initial mode is set after setup", async () => {
    const { clientTransport, log } = createV1Agent({ sessionOptions: true }); // `modes`, no config options
    using client = new AcpClient(clientTransport);
    await client.initialize();
    expect(client.supportsSessionOptions).toBe(true);
    const offered = await client.sessionOptions();
    expect(offered.configOptions?.map((o) => o.configId)).toEqual(["__v1_mode__"]);

    const session = await client.newSession({
      configOptions: [{ configId: "__v1_mode__", type: "id", value: "plan" }],
    });
    // The made-up option never reaches the agent; its mode is set the v1 way.
    expect(log.news[0]?.configOptions).toEqual([]);
    expect(log.setModes).toEqual([{ sessionId: session.sessionId, modeId: "plan" }]);
    expect(session.configOptions?.find((o) => o.configId === "__v1_mode__")?.currentValue).toBe("plan");
  });

  test("probeSessionOptions: a v1 agent's own config options and its old-style models, per model", async () => {
    const native = createV1Agent({ nativeConfigOptions: true, supportsClose: true });
    using client = new AcpClient(native.clientTransport);
    const probe = await client.probeSessionOptions({ cwd: "/work", perModel: true });
    expect(probe.source).toBe("session/new");
    const levels = Object.entries(probe.byModel!).map(([model, options]) => {
      const level = options.find((o) => o.category === "thought_level");
      return [model, level?.type === "select" ? level.options.length : 0];
    });
    expect(levels).toEqual([
      ["gemini-4-neon", 3],
      ["claude-opus-5-5", 2],
    ]);
    expect(native.log.setConfigOptions.at(-1)?.value).toBe("gemini-4-neon"); // put back
    expect(native.log.closes).toEqual([{ sessionId: "v1-sess-1" }]);

    const legacy = createV1Agent(); // `models` / `modes`, no `session/close`
    using legacyClient = new AcpClient(legacy.clientTransport);
    const old = await legacyClient.probeSessionOptions({ perModel: true });
    expect(findModelOption(old.configOptions)).toMatchObject({
      configId: "__v1_model__",
      currentValue: "gemini-4-neon",
      choices: [{ value: "gemini-4-neon" }, { value: "claude-opus-5-5" }],
    });
    expect(Object.keys(old.byModel!)).toEqual(["gemini-4-neon", "claude-opus-5-5"]);
    expect(legacy.log.setModels.map((p) => p.modelId)).toEqual(["claude-opus-5-5", "gemini-4-neon"]);
    expect(legacy.log.methods).not.toContain("session/close");
  });

  test("initial configOptions for a v1 agent without the capability are set one by one", async () => {
    const { clientTransport, log } = createV1Agent(); // v1 `models` / `modes`, no `options`
    using client = new AcpClient(clientTransport);
    await client.initialize();
    expect(client.supportsSessionOptions).toBe(false);
    await expect(client.sessionOptions()).rejects.toMatchObject({ code: -32601 });
    expect(log.methods).not.toContain("session/options");

    const session = await client.newSession({
      configOptions: [
        { configId: "__v1_model__", type: "id", value: "claude-opus-5-5" },
        { configId: "__v1_mode__", type: "id", value: "plan" },
      ],
    });
    expect(log.news[0]).not.toHaveProperty("configOptions");
    expect(log.setModels).toEqual([{ sessionId: "v1-sess-1", modelId: "claude-opus-5-5" }]);
    expect(log.setModes).toEqual([{ sessionId: "v1-sess-1", modeId: "plan" }]);
    const current = Object.fromEntries((session.configOptions ?? []).map((o) => [o.configId, o.currentValue]));
    expect(current).toEqual({ __v1_model__: "claude-opus-5-5", __v1_mode__: "plan" });
  });

  test("runs a complete v1 turn: chunks, plan, tool_call + diff, permission, current_mode_update, antigravity systemPrompt, and MCP over ACP", async () => {
    const mcpCalls: unknown[] = [];
    const clientMcp: McpHandlerLike = {
      async handleRequest(req) {
        mcpCalls.push(req);
        return { jsonrpc: "2.0", id: req.id ?? null, result: { tools: [{ name: "box" }] } };
      },
    };

    const { clientTransport, log } = createV1Agent({
      protocolVersion: 1,
      nativeConfigOptions: true,
      antigravitySystemPrompt: true,
      mcpAcp: true,
      onPrompt: async (params, notify, requestClient) => {
        const sessionId = String(params.sessionId);
        // Call the client's MCP-over-ACP server declared on session/new!
        const acpServer = (log.news[0]?.mcpServers as { type?: string; name?: string; serverId?: string }[])?.find(
          (s) => s.type === "acp",
        );
        expect(acpServer?.name).toBe("cad");
        const mcpResp = await requestClient("mcp/message", {
          serverId: acpServer!.serverId,
          requestId: "req-1",
          method: "tools/list",
        });
        expect(mcpResp.result).toEqual({ result: { tools: [{ name: "box" }] } });

        // v1 chunks without messageId
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Thinking..." },
          },
        });
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "plan",
            entries: [{ content: "Read file", priority: "high", status: "in_progress" }],
          },
        });
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            name: "edit_file",
            title: "Edit notes",
            status: "in_progress",
            rawInput: { path: "/notes.md" },
          },
        });
        // v1 permission request uses `toolCall` instead of v2 `title` + `subject`
        await requestClient("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "tc-1", title: "Edit notes" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status: "completed",
            content: [{ type: "diff", path: "/notes.md", oldText: "a", newText: "b" }],
          },
        });
        notify("session/update", {
          sessionId,
          update: { sessionUpdate: "current_mode_update", currentModeId: "plan" },
        });
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello from v1!" },
          },
        });
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 120, outputTokens: 30 },
        };
      },
    });

    const seenPermRequests: RequestPermissionRequest[] = [];
    using client = new AcpClient(clientTransport, {
      mcpServers: { cad: clientMcp },
      onPermissionRequest: async (req) => {
        seenPermRequests.push(req);
        return approveAllPermissions(req);
      },
    });

    const init = await client.initialize();
    expect(init.capabilities?.session?.systemPrompt).toEqual({});
    expect(init.capabilities?.session?.mcp?.acp).toEqual({});

    const session = await client.newSession({
      systemPrompt: "Be concise.",
      mcpServers: [{ type: "stdio", name: "helper", command: "/usr/bin/helper", args: ["--run"] }],
    });

    // Antigravity systemPrompt.append rewritten into _meta and stripped from top-level
    expect(log.news[0]).not.toHaveProperty("systemPrompt");
    expect(
      (log.news[0]?._meta as { antigravity?: { systemPrompt?: { append?: string } } })?.antigravity?.systemPrompt
        ?.append,
    ).toBe("Be concise.");
    // v2 stdio server stripped `type: "stdio"` for v1 agent, while acp server kept `type: "acp"`
    const sentServers = log.news[0]?.mcpServers as Record<string, unknown>[];
    expect(sentServers.find((s) => s.name === "helper")).toEqual({
      name: "helper",
      command: "/usr/bin/helper",
      args: ["--run"],
      env: [],
    });
    expect(sentServers.find((s) => s.name === "cad")).toMatchObject({
      type: "acp",
      name: "cad",
    });

    const updates: SessionUpdate[] = [];
    const turn = await client.prompt(session.sessionId, "Do the thing", {
      onUpdate: (u) => updates.push(u),
    });

    expect(turn.messageId).toMatch(/^v1-[0-9a-f]{8}-prompt-1$/);
    expect(turn.stopReason).toBe("end_turn");
    expect(turn.thoughts).toBe("Thinking...");
    expect(turn.text).toBe("Hello from v1!");
    expect(turn.usage).toEqual({ inputTokens: 120, outputTokens: 30, totalTokens: 150 });
    expect(turn.toolCalls).toHaveLength(1);
    expect(turn.toolCalls[0]?.status).toBe("completed");

    // Verify v1 -> v2 normalized notifications
    const planUpdate = updates.find((u) => u.sessionUpdate === "plan_update");
    expect(planUpdate).toEqual({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "default",
        entries: [{ content: "Read file", priority: "high", status: "in_progress" }],
      },
    });
    const diffUpdate = updates.find((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed");
    expect(diffUpdate?.sessionUpdate === "tool_call_update" && diffUpdate.content).toEqual([
      { type: "diff", changes: [{ operation: "modify", path: "/notes.md" }], oldText: "a", newText: "b" },
    ]);
    const modeUpdate = updates.find((u) => u.sessionUpdate === "config_option_update");
    expect(
      modeUpdate?.sessionUpdate === "config_option_update" &&
        modeUpdate.configOptions.find((o) => o.configId === "mode")?.currentValue,
    ).toBe("plan");

    // Permission request translated to v2 shape (`title` + `subject`)
    expect(seenPermRequests).toHaveLength(1);
    expect(seenPermRequests[0]?.title).toBe("Edit notes");
    expect(seenPermRequests[0]?.subject).toEqual({
      type: "tool_call",
      toolCall: {
        toolCallId: "tc-1",
        name: "edit_file",
        title: "Edit notes",
        status: "in_progress",
        rawInput: { path: "/notes.md" },
      },
    });
    expect(mcpCalls).toHaveLength(1);
  });

  test("surfaces JSON-RPC error data.details cleanly when a v1 prompt fails", async () => {
    const { clientTransport } = createV1Agent({
      protocolVersion: 1,
      onPrompt: async () => ({
        __error: {
          code: -32603,
          message: "Internal error",
          data: { details: "Invalid OAuth credentials" },
        },
      }),
    });

    using client = new AcpClient(clientTransport);
    await client.initialize();
    const { sessionId } = await client.newSession();

    let caught: unknown;
    try {
      await client.prompt(sessionId, "Hello");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as AcpError).code).toBe(-32603);
    expect((caught as AcpError).message).toBe("Internal error: Invalid OAuth credentials");
  });

  test("a session/prompt that cannot be sent fails that turn, and the session goes on", async () => {
    for (const how of ["rejects", "throws"] as const) {
      const { clientTransport, log } = createV1Agent({ protocolVersion: 1 });
      let offline = false;
      const flaky: AcpTransport = {
        ...clientTransport,
        send(message) {
          if (!offline || !("method" in message) || message.method !== "session/prompt") {
            return clientTransport.send(message);
          }
          const error = new TypeError("Failed to fetch");
          if (how === "throws") throw error;
          return Promise.reject(error);
        },
      };
      using client = new AcpClient(flaky);
      await client.initialize();
      const { sessionId } = await client.newSession();
      const states: string[] = [];
      client.onUpdate(({ update }) => {
        if (update.sessionUpdate === "state_update") states.push(update.state);
      });

      offline = true;
      const failed = await client.prompt(sessionId, "x").catch((e) => e);
      expect(failed).toBeInstanceOf(AcpError);
      expect((failed as AcpError).message).toBe("Failed to fetch");
      expect(states).toEqual(["running", "idle"]);
      expect(log.methods).not.toContain("session/prompt");

      offline = false;
      expect((await client.prompt(sessionId, "y")).stopReason).toBe("end_turn");
    }
  });

  test("a send that fails after the agent has answered does not end the turn a second time", async () => {
    const { clientTransport } = createV1Agent({ protocolVersion: 1 });
    let answered!: () => void;
    const answer = new Promise<void>((r) => {
      answered = r;
    });
    const flaky: AcpTransport = {
      ...clientTransport,
      async send(message) {
        await clientTransport.send(message);
        if (!("method" in message) || message.method !== "session/prompt") return;
        await answer;
        throw new TypeError("network connection was lost");
      },
    };
    using client = new AcpClient(flaky);
    await client.initialize();
    const { sessionId } = await client.newSession();
    const idles: unknown[] = [];
    client.onUpdate(({ update }) => {
      if (update.sessionUpdate === "state_update" && update.state === "idle") idles.push(update.stopReason);
    });
    expect((await client.prompt(sessionId, "x")).stopReason).toBe("end_turn");
    answered();
    await new Promise((r) => setTimeout(r, 5));
    expect(idles).toEqual(["end_turn"]);
  });

  test("AcpSessionStore: a prompt to a v1 agent whose connection is gone ends in an error", async () => {
    const { clientTransport } = createV1Agent({ protocolVersion: 1 });
    let gone = false;
    using store = new AcpSessionStore({
      createTransport: () => ({
        ...clientTransport,
        async send(message) {
          if (gone) throw new Error("ACP WebSocket transport is closed");
          await clientTransport.send(message);
        },
      }),
    });
    await store.send("first");
    expect(store.getSnapshot().status).toBe("ready");
    gone = true;
    await store.send("second");
    expect(store.getSnapshot()).toMatchObject({ status: "error", error: "ACP WebSocket transport is closed" });
  });

  test("rejects concurrent steering prompts against a v1 agent with -32601", async () => {
    let releaseFirst!: () => void;
    const { clientTransport } = createV1Agent({
      protocolVersion: 1,
      onPrompt: async () => {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return { stopReason: "end_turn" };
      },
    });

    using client = new AcpClient(clientTransport);
    await client.initialize();
    const { sessionId } = await client.newSession();

    const firstTurn = client.prompt(sessionId, "First");
    // Wait until the v1 agent received the first prompt
    await new Promise((r) => setTimeout(r, 10));

    let steeringErr: unknown;
    try {
      await client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Steer" }],
      });
    } catch (err) {
      steeringErr = err;
    }
    expect(steeringErr).toBeInstanceOf(AcpError);
    expect((steeringErr as AcpError).code).toBe(-32601);

    releaseFirst();
    expect((await firstTurn).stopReason).toBe("end_turn");
  });

  test("v1 agents never get prompt delivery: no capability, local and adapter refusal", async () => {
    const { clientTransport, log } = createV1Agent({ protocolVersion: 1 });
    using client = new AcpClient(clientTransport);
    const init = await client.initialize();
    expect(init.capabilities?.session?.prompt).toEqual({ image: {}, embeddedContext: {} });
    expect(client.promptDelivery).toEqual([]);
    const { sessionId } = await client.newSession();

    // AcpClient refuses an unadvertised value before sending anything
    const local = await client.prompt(sessionId, "later", { delivery: "queue" }).catch((e) => e);
    expect(local).toBeInstanceOf(AcpError);
    expect((local as AcpError).code).toBe(-32602);

    // A raw request that bypasses the check is refused by the compat layer, never forwarded
    const raw = await client
      .request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "now" }],
        delivery: "steer",
      })
      .catch((e) => e);
    expect(raw).toBeInstanceOf(AcpError);
    expect((raw as AcpError).code).toBe(-32602);
    expect(log.methods).not.toContain("session/prompt");

    // Plain prompts still work
    expect((await client.prompt(sessionId, "hi")).stopReason).toBe("end_turn");
  });

  test("v1 quota and auth.status capabilities map to v2; quota/status passes through", async () => {
    const { clientTransport } = createV1Agent({ protocolVersion: 1, quota: true });
    using client = new AcpClient(clientTransport);
    await client.initialize();
    expect(client.agentCapabilities?.quota).toEqual({});
    expect(client.agentCapabilities?.auth).toEqual({ status: {} });
    const status = await client.request<QuotaStatusResponse>("quota/status", {});
    expect(status.pools[0]?.meters[0]?.usedPercent).toBe(42);
  });

  test("v1 agents without quota advertise none", async () => {
    const { clientTransport } = createV1Agent({ protocolVersion: 1 });
    using client = new AcpClient(clientTransport);
    await client.initialize();
    expect(client.agentCapabilities?.quota).toBeUndefined();
    expect(client.agentCapabilities?.auth).toBeUndefined();
  });

  test("a v1 usage_update (used + size required) passes through as a full v2 patch", async () => {
    const { clientTransport } = createV1Agent({
      protocolVersion: 1,
      onPrompt: async (params, notify) => {
        notify("session/update", {
          sessionId: params.sessionId,
          update: { sessionUpdate: "usage_update", used: 1200, size: 200000, cost: { amount: 0.5, currency: "USD" } },
        });
        return { stopReason: "end_turn" };
      },
    });
    using client = new AcpClient(clientTransport);
    const updates: SessionUpdate[] = [];
    client.onUpdate(({ update }) => {
      if (update.sessionUpdate === "usage_update") updates.push(update);
    });
    await client.initialize();
    const { sessionId } = await client.newSession();
    await client.prompt(sessionId, "hi");
    expect(updates).toEqual([
      { sessionUpdate: "usage_update", used: 1200, size: 200000, cost: { amount: 0.5, currency: "USD" } },
    ]);
  });

  describe("token usage", () => {
    // A v1 agent in transition: `token_usage` per model call, and the same tokens once more
    // on the prompt response (the field ACP removed).
    function meteredAgent(withTokenUsage: boolean) {
      return createV1Agent({
        protocolVersion: 1,
        onPrompt: async (params, notify) => {
          const send = (update: Record<string, unknown>) =>
            notify("session/update", { sessionId: params.sessionId, update });
          send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
          if (withTokenUsage) {
            send({
              sessionUpdate: "token_usage",
              usage: { totalTokens: 10, inputTokens: 7, outputTokens: 3 },
              model: "m",
            });
            send({ sessionUpdate: "token_usage", usage: { totalTokens: 5 } }); // only the total
            send({
              sessionUpdate: "usage_update",
              used: 15,
              size: 1000,
              cumulativeUsage: { totalTokens: 900, models: [{ model: "m", usage: { totalTokens: 900 } }] },
            });
          }
          return { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 3 } };
        },
      });
    }

    test("a turn's token_usage updates are its usage, not the prompt response's", async () => {
      const { clientTransport, log } = meteredAgent(true);
      using client = new AcpClient(clientTransport);
      const updates: SessionUpdate[] = [];
      client.onUpdate(({ update }) => {
        if (update.sessionUpdate === "token_usage" || update.sessionUpdate === "usage_update") {
          updates.push(update);
        }
      });
      await client.initialize();
      // A v1 agent sends `token_usage` only to a client that asked for it.
      expect(log.initializes[0]!.clientCapabilities).toMatchObject({
        session: { tokenUsage: {}, configOptions: { boolean: {} }, notices: {}, compaction: {} },
      });
      const { sessionId } = await client.newSession();
      const turn = await client.prompt(sessionId, "hi");
      expect(turn.usage).toEqual({ totalTokens: 15, inputTokens: 7, outputTokens: 3 });
      expect(updates.map((u) => u.sessionUpdate)).toEqual(["token_usage", "token_usage", "usage_update"]);
      expect(updates.at(-1)).toMatchObject({
        cumulativeUsage: { totalTokens: 900, models: [{ model: "m", usage: { totalTokens: 900 } }] },
      });
    });

    test("an agent without token_usage still reports through the prompt response", async () => {
      const { clientTransport } = meteredAgent(false);
      using client = new AcpClient(clientTransport);
      await client.initialize();
      const { sessionId } = await client.newSession();
      const turn = await client.prompt(sessionId, "hi");
      expect(turn.usage).toEqual({ inputTokens: 12, outputTokens: 3, totalTokens: 15 });
    });

    test("a prompt response's usage needs only a total", async () => {
      const { clientTransport } = createV1Agent({
        protocolVersion: 1,
        onPrompt: async () => ({ stopReason: "end_turn", usage: { totalTokens: 42, inputTokens: -1 } }),
      });
      using client = new AcpClient(clientTransport);
      await client.initialize();
      const { sessionId } = await client.newSession();
      expect((await client.prompt(sessionId, "hi")).usage).toEqual({ totalTokens: 42 });
    });

    test("the session store shows the turn's usage and the agent's running total", async () => {
      const { clientTransport } = meteredAgent(true);
      using store = new AcpSessionStore({ createTransport: () => clientTransport });
      await store.send("hi");
      const snap = store.getSnapshot();
      const turnUsage = { totalTokens: 15, inputTokens: 7, outputTokens: 3 };
      expect(snap.usage).toEqual(turnUsage);
      expect(snap.messages.at(-1)).toMatchObject({ role: "assistant", usage: turnUsage });
      expect(snap.context).toMatchObject({ used: 15, size: 1000, cumulativeUsage: { totalTokens: 900 } });
    });
  });

  test("passes real v2 agents straight through untouched", async () => {
    const [clientTransport, agentTransport] = createMemoryTransportPair();
    const seenRequests: JsonRpcMessage[] = [];

    agentTransport.onMessage((msg) => {
      seenRequests.push(msg);
      if (!("method" in msg) || !("id" in msg)) return;
      if (msg.method === "initialize") {
        void agentTransport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: "real-v2", version: "2.0.0" },
            capabilities: { session: { systemPrompt: {}, mcp: { acp: {} } } },
          },
        });
      } else if (msg.method === "session/set_config_option") {
        void agentTransport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { configOptions: [] },
        });
      }
    });

    using client = new AcpClient(clientTransport);
    const init = await client.initialize();
    expect(init.info.name).toBe("real-v2");

    // v2 `type: "id"` is NOT stripped when speaking to a real v2 agent
    await client.setConfigOption("s1", "model", "m2");
    const setReq = seenRequests.find((m) => "method" in m && m.method === "session/set_config_option");
    expect(setReq && "params" in setReq && setReq.params).toEqual({
      sessionId: "s1",
      configId: "model",
      type: "id",
      value: "m2",
    });
  });

  test("initialize carries v1's clientCapabilities and clientInfo for a v1 agent", async () => {
    const { clientTransport, log } = createV1Agent();
    using client = new AcpClient(clientTransport, {
      clientInfo: { name: "test-client", version: "9.9.9" },
      onElicitationRequest: () => ({ action: "decline" }),
    });
    await client.initialize();
    expect(log.initializes).toHaveLength(1);
    const params = log.initializes[0]!;
    expect(params.clientInfo).toEqual({ name: "test-client", version: "9.9.9" });
    expect(params.clientCapabilities).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      subagents: {},
      elicitation: { form: {}, url: {} },
      session: { tokenUsage: {}, configOptions: { boolean: {} }, notices: {}, compaction: {} },
    });
    // v2's own fields stay for a v2 agent
    expect(params.capabilities).toEqual({ elicitation: { form: {}, url: {} } });
    expect(params.info).toEqual({ name: "test-client", version: "9.9.9" });
  });

  test("a v2 agent gets both shapes and still initializes and passes through", async () => {
    const [clientTransport, agentTransport] = createMemoryTransportPair();
    const seen: JsonRpcMessage[] = [];
    agentTransport.onMessage((msg) => {
      seen.push(msg);
      if ("method" in msg && "id" in msg && msg.method === "initialize") {
        void agentTransport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: 2, info: { name: "real-v2", version: "2.0.0" }, capabilities: {} },
        });
      }
    });
    using client = new AcpClient(clientTransport);
    expect((await client.initialize()).info.name).toBe("real-v2");
    const init = seen[0] as { params: RpcMsg };
    expect(init.params.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(init.params.capabilities).toEqual({});
    expect(init.params.clientCapabilities).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      subagents: {},
      session: { tokenUsage: {}, configOptions: { boolean: {} }, notices: {}, compaction: {} },
    });
  });
});

describe("toV1ClientCapabilities", () => {
  test("maps v2 capabilities field by field", () => {
    expect(
      toV1ClientCapabilities({
        auth: { terminal: {}, _meta: { a: 1 } },
        elicitation: { form: {}, url: null, _meta: { b: 2 } },
        session: {
          promptSuggestions: { image: {}, audio: null, embeddedContext: { _meta: { c: 3 } } },
          commands: { skill: {} },
        },
        _meta: { d: 4 },
      }),
    ).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      subagents: {},
      auth: { terminal: true, _meta: { a: 1 } },
      elicitation: { form: {}, _meta: { b: 2 } },
      session: {
        tokenUsage: {},
        configOptions: { boolean: {} },
        notices: {},
        compaction: {},
        promptSuggestions: { image: {}, embeddedContext: { _meta: { c: 3 } } },
      },
      _meta: { d: 4 },
    });
  });

  // `session.tokenUsage` is always there: a v1 agent sends `token_usage` only when asked.
  const EMPTY_V1_CAPS = {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    subagents: {},
    session: { tokenUsage: {}, configOptions: { boolean: {} }, notices: {}, compaction: {} },
  };

  test("leaves out what is not advertised", () => {
    const empty = EMPTY_V1_CAPS;
    expect(toV1ClientCapabilities(undefined)).toEqual(empty);
    expect(toV1ClientCapabilities({})).toEqual(empty);
    expect(toV1ClientCapabilities({ session: { commands: { skill: {} } } })).toEqual(empty);
    expect(toV1ClientCapabilities({ auth: { terminal: null } })).toEqual({ ...empty, auth: { terminal: false } });
  });

  test("keeps capability objects advertised as {} (text-only prompt suggestions)", () => {
    expect(toV1ClientCapabilities({ elicitation: {}, session: { promptSuggestions: {} } })).toEqual({
      ...EMPTY_V1_CAPS,
      elicitation: {},
      session: { tokenUsage: {}, configOptions: { boolean: {} }, notices: {}, compaction: {}, promptSuggestions: {} },
    });
  });

  test("initialize is sent again without the v1 fields when a strict agent rejects them", async () => {
    const [clientTransport, agentTransport] = createMemoryTransportPair();
    const seen: RpcMsg[] = [];
    agentTransport.onMessage((msg) => {
      const m = msg as unknown as RpcMsg;
      seen.push(m);
      if (m.method !== "initialize") return;
      const params = m.params as RpcMsg;
      void agentTransport.send(
        "clientCapabilities" in params || "clientInfo" in params
          ? ({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params" } } as JsonRpcMessage)
          : ({
              jsonrpc: "2.0",
              id: m.id,
              result: { protocolVersion: 2, info: { name: "strict-v2", version: "1" }, capabilities: {} },
            } as JsonRpcMessage),
      );
    });
    using client = new AcpClient(clientTransport);
    expect((await client.initialize()).info.name).toBe("strict-v2");
    expect(seen).toHaveLength(2);
    expect(Object.keys(seen[1]!.params as RpcMsg).sort()).toEqual(["capabilities", "info", "protocolVersion"]);
  });

  test("other initialize errors are not retried", async () => {
    const [clientTransport, agentTransport] = createMemoryTransportPair();
    let calls = 0;
    agentTransport.onMessage((msg) => {
      const m = msg as unknown as RpcMsg;
      if (m.method !== "initialize") return;
      calls++;
      void agentTransport.send({
        jsonrpc: "2.0",
        id: m.id,
        error: { code: -32000, message: "Auth required" },
      } as JsonRpcMessage);
    });
    using client = new AcpClient(clientTransport);
    await expect(client.initialize()).rejects.toThrow(/Auth required/);
    expect(calls).toBe(1);
  });
});
