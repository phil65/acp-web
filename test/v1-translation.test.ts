import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  createMemoryTransportPair,
  type AcpClientOptions,
  type AcpTransport,
  type AgentRequestContext,
  type JsonRpcMessage,
} from "../src/index.js";

type Msg = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown };
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A v1 agent that says of itself what `about` has. Its turns only end with `end`. */
async function connect(
  about: object = {},
  setup: object = {},
  options: AcpClientOptions = {},
  change: (transport: AcpTransport) => void = () => {},
) {
  const [transport, side] = createMemoryTransportPair();
  change(transport);
  const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
  const received: Msg[] = [];
  let promptId: Msg["id"];
  side.onMessage((raw) => {
    const msg = raw as Msg;
    const { id, method } = msg;
    if (method === "initialize")
      send({ id, result: { protocolVersion: 1, agentInfo: { name: "a", version: "1" }, ...about } });
    else if (method === "session/new") send({ id, result: { sessionId: "s", ...setup } });
    else if (method === "session/prompt") promptId = id;
    else {
      received.push(msg);
      if (method && id !== undefined) send({ id, result: {} });
    }
  });
  const client = new AcpClient(transport, options);
  const init = await client.initialize();
  const session = await client.newSession();
  const updates: Record<string, unknown>[] = [];
  client.onUpdate((notification) => updates.push(notification.update as unknown as Record<string, unknown>));
  return {
    client,
    init,
    session,
    received,
    updates,
    ask: (id: string, method = "session/request_permission", params: object = {}) =>
      send({ id, method, params: { sessionId: "s", title: "Run rm", message: "Which?", options: [], ...params } }),
    update: (update: object) => send({ method: "session/update", params: { sessionId: "s", update } }),
    end: (answer: object) => send({ id: promptId, ...answer }),
  };
}

const answers = (received: Msg[]) => received.filter((m) => !m.method).map((m) => [m.id, m.result]);
const refused = { outcome: { outcome: "cancelled" } };

describe("what a v1 agent says of itself", () => {
  test("stdio MCP servers are always possible: v1 requires it and has no capability for it", async () => {
    const plain = await connect();
    expect(plain.init.capabilities?.session?.mcp).toEqual({ stdio: {} });
    const more = await connect({ agentCapabilities: { mcpCapabilities: { http: true, sse: false } } });
    expect(more.init.capabilities?.session?.mcp).toEqual({ stdio: {}, http: {} });
  });

  test("a terminal login keeps its arguments and environment", async () => {
    const { init } = await connect({
      authMethods: [
        { id: "tui", name: "Log in", type: "terminal", args: ["login"], env: { NO_BROWSER: "1" } },
        { id: "web", name: "Browser" },
      ],
    });
    expect(init.authMethods).toEqual([
      {
        type: "terminal",
        methodId: "tui",
        name: "Log in",
        args: ["login"],
        env: [{ name: "NO_BROWSER", value: "1" }],
      },
      { type: "agent", methodId: "web", name: "Browser" },
    ]);
  });

  test("auth/login and auth/logout are v1's authenticate and logout", async () => {
    const { client, received } = await connect();
    await client.request("auth/login", { methodId: "web" });
    await client.request("auth/logout", {});
    expect(received.map((m) => [m.method, m.params])).toEqual([
      ["authenticate", { methodId: "web" }],
      ["logout", {}],
    ]);
  });

  test("groups of an option's values keep their id", async () => {
    const group = (id: string) => ({ group: id, name: "Fast", options: [{ value: id, name: id }] });
    const { session } = await connect(
      {},
      { configOptions: [{ id: "m", name: "M", type: "select", currentValue: "a", options: [group("a"), group("b")] }] },
    );
    const option = session.configOptions?.[0];
    expect(option?.type === "select" && option.options.map((o) => "groupId" in o && o.groupId)).toEqual(["a", "b"]);
  });
});

test("null in a tool call is no change in v1, but would clear the field in v2", async () => {
  const { update, updates } = await connect();
  update({ sessionUpdate: "tool_call", toolCallId: "t", title: "Edit", rawInput: null });
  update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed", title: null, content: null });
  await tick();
  expect(updates).toEqual([
    { sessionUpdate: "tool_call_update", toolCallId: "t", title: "Edit" },
    { sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" },
  ]);
});

describe("questions of a v1 agent", () => {
  const signals: AbortSignal[] = [];
  const never = (_: unknown, { signal }: AgentRequestContext) => {
    signals.push(signal);
    return new Promise<never>(() => {});
  };
  const options = { onPermissionRequest: never, onElicitationRequest: never };

  for (const how of ["the turn ends", "the turn is cancelled"]) {
    test(`are withdrawn when ${how}`, async () => {
      signals.length = 0;
      const agent = await connect({}, {}, options);
      const turn = agent.client.prompt("s", "clean up");
      await tick();
      agent.ask("p");
      agent.ask("e", "elicitation/create");
      await tick();
      expect(signals.map((s) => s.aborted)).toEqual([false, false]);
      if (how === "the turn ends") agent.end({ result: { stopReason: "end_turn" } });
      else await agent.client.cancel("s");
      await tick();
      expect(signals.map((s) => s.aborted)).toEqual([true, true]);
      expect(answers(agent.received)).toEqual([
        ["p", refused],
        ["e", { action: "cancel" }],
      ]);
      if (how !== "the turn ends") agent.end({ result: { stopReason: "cancelled" } });
      await turn;
    });
  }

  test("after a cancel nobody sees them, and an error is only its end; the next turn is as before", async () => {
    signals.length = 0;
    const agent = await connect({}, {}, options);
    const turn = agent.client.prompt("s", "clean up");
    await tick();
    await agent.client.cancel("s");
    agent.ask("late");
    agent.ask("late too", "elicitation/create");
    await tick();
    expect(signals).toEqual([]);
    expect(answers(agent.received)).toEqual([
      ["late", refused],
      ["late too", { action: "cancel" }],
    ]);
    agent.end({ error: { code: -32603, message: "aborted" } });
    expect((await turn).stopReason).toBe("cancelled");

    const next = agent.client.prompt("s", "again");
    next.catch(() => {});
    await tick();
    agent.ask("p");
    await tick();
    expect(signals).toHaveLength(1);
    agent.end({ error: { code: -32603, message: "broken" } });
    await expect(next).rejects.toThrow("broken");
  });

  test("a cancel that takes long to be sent leaves those of the next turn alone", async () => {
    signals.length = 0;
    let sent = () => {};
    const agent = await connect({}, {}, options, (transport) => {
      const send = transport.send.bind(transport);
      transport.send = async (message) => {
        await send(message);
        if ("method" in message && message.method === "session/cancel") await new Promise<void>((r) => (sent = r));
      };
    });
    const turn = agent.client.prompt("s", "clean up");
    await tick();
    const cancel = agent.client.cancel("s");
    await tick();
    agent.end({ result: { stopReason: "cancelled" } });
    await turn;
    agent.client.prompt("s", "again").catch(() => {});
    await tick();
    agent.ask("p");
    await tick();
    sent();
    await cancel;
    await tick();
    expect(signals.map((s) => s.aborted)).toEqual([false]);
  });
});
