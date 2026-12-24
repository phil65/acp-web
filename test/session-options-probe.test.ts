import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  approveAllPermissions,
  createMemoryTransportPair,
  findModelOption,
  type JsonRpcMessage,
  type SessionConfigOption,
} from "../src/index.js";

type Rpc = Record<string, unknown>;

/** Each model with its own thought levels; `haiku` has none. */
const LEVELS: Record<string, string[]> = { sonnet: ["low", "high"], opus: ["low", "high", "max"], haiku: [] };

const optionsFor = (model: string) => [
  {
    configId: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: [
      { groupId: "big", name: "Big", options: [{ value: "opus", name: "Opus" }] },
      {
        groupId: "small",
        name: "Small",
        options: [
          { value: "sonnet", name: "Sonnet" },
          { value: "haiku", name: "Haiku" },
        ],
      },
    ],
  },
  ...(LEVELS[model]!.length > 0
    ? [
        {
          configId: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: "low",
          options: LEVELS[model]!.map((value) => ({ value, name: value })),
        },
      ]
    : []),
];

interface AgentOptions {
  /** `capabilities.session`. */
  session?: Rpc;
  /** Errors by method, or by `model:<value>` for one model. */
  errors?: Record<string, { code: number; message: string }>;
  /** Methods (or `model:<value>`) that get no answer. */
  silent?: string[];
  /** Every session is "s1". */
  sameId?: boolean;
  /** Runs before `session/new` is answered. */
  beforeNew?: (agent: { ask(method: string, params: Rpc): Promise<Rpc> }, requestId: number) => Promise<void>;
  /** Runs after a session was created. */
  afterNew?: (agent: { ask(method: string, params: Rpc): Promise<Rpc>; update(): void }) => void;
}

function createAgent(opts: AgentOptions = {}) {
  const [clientTransport, agentTransport] = createMemoryTransportPair();
  const seen: { method: string; params: Rpc }[] = [];
  const asked = new Map<string, (msg: Rpc) => void>();
  const held: (() => void)[] = [];
  let sessions = 0;
  let model = "sonnet";
  const send = (msg: Rpc) => void agentTransport.send({ jsonrpc: "2.0", ...msg } as unknown as JsonRpcMessage);
  const ask = (method: string, params: Rpc) =>
    new Promise<Rpc>((resolve) => {
      const id = `agent-${asked.size}`;
      asked.set(id, resolve);
      send({ id, method, params });
    });
  agentTransport.onMessage((raw) => {
    void (async () => {
      const msg = raw as unknown as { id?: number; method?: string; params?: Rpc };
      if (!msg.method) return asked.get(String(msg.id))?.(msg as Rpc);
      const { method, params = {} } = msg;
      seen.push({ method, params });
      const what = method === "session/set_config_option" ? `model:${String(params.value)}` : method;
      const answer = () => {
        const error = opts.errors?.[what];
        if (error) return send({ id: msg.id, error });
        if (method === "session/set_config_option") model = String(params.value);
        const results: Record<string, () => unknown> = {
          initialize: () => ({
            protocolVersion: 2,
            info: { name: "probe-agent", version: "3.1.4" },
            capabilities: { session: opts.session ?? {} },
          }),
          "session/options": () => ({ configOptions: optionsFor("sonnet") }),
          "session/new": () => ({
            sessionId: `s${opts.sameId ? (sessions = 1) : ++sessions}`,
            configOptions: optionsFor("sonnet"),
          }),
          "session/set_config_option": () => ({ configOptions: optionsFor(model) }),
          "session/close": () => ({}),
          "session/delete": () => ({}),
        };
        send({ id: msg.id, result: results[method]!() });
        if (method === "session/new") {
          const sessionId = `s${sessions}`;
          opts.afterNew?.({
            ask: (m, p) => ask(m, { sessionId, ...p }),
            update: () =>
              send({
                method: "session/update",
                params: { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [] } },
              }),
          });
        }
      };
      if (opts.silent?.includes(what)) return held.push(answer);
      if (method === "session/new") await opts.beforeNew?.({ ask }, msg.id!);
      answer();
    })();
  });
  return {
    clientTransport,
    agentTransport,
    /** Answers what `silent` held back. */
    release: () => held.splice(0).forEach((answer) => answer()),
    methods: () => seen.map((s) => s.method),
    sent: (method: string) => seen.filter((s) => s.method === method).map((s) => s.params),
  };
}

const AUTH = { code: -32000, message: "Authentication required" };
const levelsOf = (options: SessionConfigOption[] | undefined) => {
  const effort = options?.find((o) => o.category === "thought_level");
  return effort?.type === "select" ? effort.options.map((o) => ("value" in o ? o.value : o.groupId)) : null;
};
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

describe("probeSessionOptions", () => {
  test("asks session/options where the agent advertises it, and initializes the client itself", async () => {
    const agent = createAgent({ session: { options: {} } });
    using client = new AcpClient(agent.clientTransport);
    const probe = await client.probeSessionOptions({ cwd: "/work", additionalDirectories: ["/lib"], _meta: { a: 1 } });
    expect(probe.source).toBe("session/options");
    expect(probe).not.toHaveProperty("byModel");
    expect(findModelOption(probe.configOptions)).toEqual({
      configId: "model",
      currentValue: "sonnet",
      choices: [
        { value: "opus", name: "Opus" },
        { value: "sonnet", name: "Sonnet" },
        { value: "haiku", name: "Haiku" },
      ],
    });
    expect(client.agentInfo?.version).toBe("3.1.4");
    expect(agent.sent("session/options")).toEqual([{ cwd: "/work", additionalDirectories: ["/lib"], _meta: { a: 1 } }]);
    // Initialized already: not again. `perModel` makes no session either.
    const again = await client.probeSessionOptions({ perModel: true });
    expect(Object.keys(again.byModel!)).toEqual(["sonnet"]);
    expect(agent.methods()).toEqual(["initialize", "session/options", "session/options"]);
  });

  test("shares an initialize that is under way", async () => {
    const agent = createAgent({ session: { options: {} } });
    using client = new AcpClient(agent.clientTransport);
    await Promise.all([client.initialize(), client.probeSessionOptions()]);
    expect(agent.sent("initialize")).toHaveLength(1);
  });

  test("not advertised: a throwaway session without MCP servers answers and is closed", async () => {
    const agent = createAgent({ session: { mcp: { acp: {} } } });
    using client = new AcpClient(agent.clientTransport, {
      mcpServers: { page: { handleRequest: async () => null } },
    });
    const probe = await client.probeSessionOptions({ cwd: "/work", _meta: { a: 1 } });
    expect(probe).toEqual({ source: "session/new", configOptions: optionsFor("sonnet") as SessionConfigOption[] });
    expect(agent.sent("session/new")).toEqual([{ cwd: "/work", _meta: { a: 1 }, mcpServers: [] }]);
    expect(agent.methods()).toEqual(["initialize", "session/new", "session/close"]);
  });

  test("deletes the throwaway session where the agent can, else closes it", async () => {
    const able = createAgent({ session: { delete: {} } });
    using first = new AcpClient(able.clientTransport);
    await first.probeSessionOptions();
    expect(able.methods()).toEqual(["initialize", "session/new", "session/delete"]);

    const failing = createAgent({
      session: { delete: {} },
      errors: { "session/delete": { code: -32603, message: "Internal error" } },
    });
    using second = new AcpClient(failing.clientTransport);
    await second.probeSessionOptions();
    expect(failing.methods().slice(2)).toEqual(["session/delete", "session/close"]);
  });

  test("advertised but failing: falls back, and a failing clean-up does not hide the result", async () => {
    const agent = createAgent({
      session: { options: {} },
      errors: {
        "session/options": { code: -32603, message: "Internal error" },
        "session/close": { code: -32603, message: "Internal error" },
      },
    });
    using client = new AcpClient(agent.clientTransport);
    expect((await client.probeSessionOptions()).source).toBe("session/new");
    expect(agent.methods()).toEqual(["initialize", "session/options", "session/new", "session/close"]);
  });

  test("an auth error reaches the caller, without a try in a session", async () => {
    const advertised = createAgent({ session: { options: {} }, errors: { "session/options": AUTH } });
    using first = new AcpClient(advertised.clientTransport);
    await expect(first.probeSessionOptions()).rejects.toMatchObject({ name: "AcpError", ...AUTH });
    expect(advertised.sent("session/new")).toHaveLength(0);

    const fallback = createAgent({ errors: { "session/new": AUTH } });
    using second = new AcpClient(fallback.clientTransport);
    await expect(second.probeSessionOptions()).rejects.toMatchObject({ name: "AcpError", ...AUTH });
    expect(fallback.methods()).toEqual(["initialize", "session/new"]);
  });

  test("times out in every step, and ends a session that comes too late", async () => {
    for (const method of ["initialize", "session/options", "session/new"]) {
      const agent = createAgent({
        session: method === "session/options" ? { options: {} } : {},
        silent: [method],
      });
      using client = new AcpClient(agent.clientTransport);
      await expect(client.probeSessionOptions({ timeoutMs: 20 })).rejects.toMatchObject({ name: "TimeoutError" });
      expect(agent.methods().at(-1)).toBe(method);
      agent.release();
      await tick();
      expect(agent.sent("session/close")).toEqual(method === "session/new" ? [{ sessionId: "s1" }] : []);
    }
  });

  test("a connection that closes meanwhile ends the probe at once", async () => {
    const agent = createAgent({ session: { options: {} }, silent: ["session/options"] });
    using client = new AcpClient(agent.clientTransport);
    const probe = client.probeSessionOptions();
    await tick();
    agent.agentTransport.close();
    await expect(probe).rejects.toMatchObject({ code: -32000, message: "closed" });
  });

  test("perModel: a connection that closes is an error, not a short list", async () => {
    const agent = createAgent({ silent: ["model:opus"] });
    using client = new AcpClient(agent.clientTransport);
    const probe = client.probeSessionOptions({ perModel: true });
    await tick();
    agent.agentTransport.close();
    await expect(probe).rejects.toMatchObject({ code: -32000 });
    expect(agent.sent("session/set_config_option")).toHaveLength(1);
  });

  test("a session id the agent uses again belongs to the new session", async () => {
    const agent = createAgent({ sameId: true, afterNew: ({ update }) => setTimeout(update, 5) });
    using client = new AcpClient(agent.clientTransport);
    const heard: string[] = [];
    client.onUpdate(({ sessionId }) => heard.push(sessionId));
    await client.probeSessionOptions();
    await tick(15);
    expect(heard).toEqual([]);
    await client.newSession();
    await tick(15);
    expect(heard).toEqual(["s1"]);
  });

  test("the signal gives the probe up with its reason", async () => {
    const agent = createAgent({ silent: ["model:opus"] });
    using client = new AcpClient(agent.clientTransport);
    const reason = new Error("dialog closed");
    await expect(client.probeSessionOptions({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(agent.methods()).toEqual([]);

    const controller = new AbortController();
    const probe = client.probeSessionOptions({ perModel: true, signal: controller.signal });
    await tick();
    controller.abort(reason);
    await expect(probe).rejects.toBe(reason);
    expect(agent.sent("session/set_config_option").map((p) => p.value)).toEqual(["opus", "sonnet"]);
    expect(agent.sent("session/close")).toHaveLength(1);
  });

  test("perModel: each model's own options, the refused one left out, the first model put back", async () => {
    const agent = createAgent();
    using client = new AcpClient(agent.clientTransport);
    const probe = await client.probeSessionOptions({ perModel: true });
    expect(levelsOf(probe.configOptions)).toEqual(["low", "high"]);
    expect(Object.fromEntries(Object.entries(probe.byModel!).map(([m, options]) => [m, levelsOf(options)]))).toEqual({
      sonnet: ["low", "high"],
      opus: ["low", "high", "max"],
      haiku: null,
    });
    expect(agent.sent("session/set_config_option").map((p) => p.value)).toEqual(["opus", "haiku", "sonnet"]);
    expect(agent.methods().at(-1)).toBe("session/close");

    const refusing = createAgent({ errors: { "model:opus": { code: -32602, message: "Not in your plan" } } });
    using second = new AcpClient(refusing.clientTransport);
    const partial = await second.probeSessionOptions({ perModel: true });
    expect(Object.keys(partial.byModel!)).toEqual(["sonnet", "haiku"]);

    const capped = await second.probeSessionOptions({ perModel: 1 });
    expect(Object.keys(capped.byModel!)).toEqual(["sonnet"]); // the one tried was refused
    const before = refusing.sent("session/set_config_option").length;
    await second.probeSessionOptions({ perModel: -1 });
    expect(refusing.sent("session/set_config_option")).toHaveLength(before);
  });

  test("perModel: a timeout keeps what was learned, and still cleans up", async () => {
    const agent = createAgent({ silent: ["model:haiku"] });
    using client = new AcpClient(agent.clientTransport);
    const probe = await client.probeSessionOptions({ perModel: true, timeoutMs: 30 });
    expect(Object.keys(probe.byModel!)).toEqual(["sonnet", "opus"]);
    expect(agent.sent("session/set_config_option").at(-1)?.value).toBe("sonnet");
    expect(agent.sent("session/close")).toHaveLength(1);
  });

  test("a clean-up without an answer holds the result back only briefly", async () => {
    const agent = createAgent({ silent: ["session/close"] });
    using client = new AcpClient(agent.clientTransport);
    const started = Date.now();
    expect((await client.probeSessionOptions({ timeoutMs: 100 })).source).toBe("session/new");
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  test("a client in use hears nothing of the throwaway session", async () => {
    const answers: Promise<Rpc>[] = [];
    const agent = createAgent({
      beforeNew: async ({ ask }, requestId) => {
        answers.push(ask("elicitation/create", { requestId, mode: "url", message: "Trust this folder?" }));
        await answers[0];
      },
      afterNew: ({ ask, update }) => {
        update();
        answers.push(
          ask("session/request_permission", { title: "Run", options: [{ optionId: "y", kind: "allow_once" }] }),
        );
        answers.push(ask("elicitation/create", { mode: "url", message: "Sign in?" }));
        setTimeout(update, 2); // after `session/close` was answered, as Antigravity does
      },
    });
    const heard: string[] = [];
    using client = new AcpClient(agent.clientTransport, {
      onPermissionRequest: (params) => {
        heard.push("permission");
        return approveAllPermissions(params);
      },
      onElicitationRequest: () => {
        heard.push("elicitation");
        return { action: "accept" };
      },
    });
    client.onUpdate(() => heard.push("update"));
    client.onNotification((method) => heard.push(method));
    await client.probeSessionOptions();
    await tick(10);
    expect((await Promise.all(answers)).map((answer) => answer.result)).toEqual([
      { action: "cancel" },
      { outcome: { outcome: "cancelled" } },
      { action: "cancel" },
    ]);
    expect(heard).toEqual([]);
  });

  test("a relative cwd is refused before anything is sent", async () => {
    const agent = createAgent();
    using client = new AcpClient(agent.clientTransport);
    await expect(client.probeSessionOptions({ cwd: "work" })).rejects.toMatchObject({ code: -32602 });
    expect(agent.methods()).toEqual([]);
  });
});

describe("findModelOption", () => {
  test("null without a select option of category model", () => {
    expect(findModelOption(undefined)).toBeNull();
    expect(findModelOption(optionsFor("sonnet").slice(1) as SessionConfigOption[])).toBeNull();
  });
});
