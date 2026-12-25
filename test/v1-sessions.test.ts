import { describe, expect, test } from "bun:test";
import { AcpClient, AcpSessionStore, createMemoryTransportPair, type JsonRpcMessage } from "../src/index.js";

type Msg = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

/** An ACP v1 agent. `on` answers a request with its result, or throws the error to answer with. */
function v1Agent(
  agentCapabilities: object,
  on: (msg: Msg, send: (m: object) => void) => object | undefined | Promise<object | undefined>,
) {
  const [transport, side] = createMemoryTransportPair();
  const received: Msg[] = [];
  const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
  side.onMessage(async (raw) => {
    const msg = raw as Msg;
    received.push(msg);
    if (msg.method === "initialize") {
      const agentInfo = { name: "a", version: "1" };
      return send({ id: msg.id, result: { protocolVersion: 1, agentInfo, agentCapabilities } });
    }
    const result = await on(msg, send);
    if (msg.id === undefined || !msg.method) return;
    send(result ? { id: msg.id, result } : { id: msg.id, error: { code: -32601, message: "Method not found" } });
  });
  const params = (method: string) => received.find((m) => m.method === method)?.params;
  return { transport, received, params, methods: () => received.map((m) => m.method) };
}

const text = (t: string) => ({ type: "text", text: t });
const update = (u: object) => ({ method: "session/update", params: { sessionId: "s", update: u } });

describe("going on with a session of a v1 agent", () => {
  /** Has a conversation of two turns, without message ids. */
  function stored(agentCapabilities: object, modes = false) {
    return v1Agent(agentCapabilities, ({ method }, send) => {
      const setup = modes ? { modes: { currentModeId: "plan", availableModes: [{ id: "plan", name: "Plan" }] } } : {};
      if (method === "session/load") {
        for (const n of [1, 2]) {
          send(update({ sessionUpdate: "user_message_chunk", content: text(`question ${n}`) }));
          send(update({ sessionUpdate: "agent_message_chunk", content: text(`answer ${n}`) }));
          send(update({ sessionUpdate: "tool_call", toolCallId: `c${n}`, title: "Read", status: "completed" }));
        }
        const command = { name: "review", description: "Review" };
        send(update({ sessionUpdate: "available_commands_update", availableCommands: [command] }));
        return setup;
      }
      if (method === "session/resume") return setup;
      if (method === "session/prompt") {
        send(update({ sessionUpdate: "agent_message_chunk", content: text("answer 3") }));
        return { stopReason: "end_turn" };
      }
      return undefined;
    });
  }
  const load = { loadSession: true };
  const resume = { sessionCapabilities: { resume: {} } };

  test("a replay comes from session/load, also when the agent has session/resume", async () => {
    for (const capabilities of [load, { ...load, ...resume }]) {
      const agent = stored(capabilities, true);
      using store = new AcpSessionStore({ createTransport: () => agent.transport, sessionParams: { cwd: "/w" } });
      expect(await store.resume("s", { replayFrom: { type: "start" } })).toBe("s");
      const { messages, status, configOptions } = store.getSnapshot();
      expect(messages.map((m) => `${m.role}: ${m.text}`)).toEqual([
        "user: question 1",
        "assistant: answer 1",
        "user: question 2",
        "assistant: answer 2",
      ]);
      expect(messages[3]!.toolCalls.map((t) => t.toolCallId)).toEqual(["c2"]);
      expect(status).toBe("ready");
      expect(configOptions[0]!.currentValue).toBe("plan");
      expect(agent.methods()).toEqual(["initialize", "session/load"]);
      expect(agent.params("session/load")).toEqual({ sessionId: "s", cwd: "/w", mcpServers: [] });
      await store.send("question 3");
      expect(store.getSnapshot().messages.map((m) => m.text)).toEqual([
        ...["question 1", "answer 1", "question 2", "answer 2"],
        ...["question 3", "answer 3"],
      ]);
    }
  });

  test("a client sees the end of the replay before the answer", async () => {
    using client = new AcpClient(stored(load).transport);
    await client.initialize();
    const seen: string[] = [];
    client.onUpdate(({ update: u }) => seen.push(u.sessionUpdate));
    await client.resumeSession({ sessionId: "s", replayFrom: { type: "start" } });
    expect(seen.slice(-3)).toEqual(["available_commands_update", "replay_complete", "state_update"]);
  });

  test("without a replay it is session/resume, or session/load with the history left out", async () => {
    for (const capabilities of [resume, { ...load, ...resume }, load]) {
      const agent = stored(capabilities);
      using client = new AcpClient(agent.transport);
      await client.initialize();
      const seen: string[] = [];
      client.onUpdate(({ update: u }) => seen.push(u.sessionUpdate));
      await client.resumeSession({ sessionId: "s" });
      const method = capabilities === load ? "session/load" : "session/resume";
      expect(agent.methods()).toEqual(["initialize", method]);
      expect(seen).toEqual(method === "session/load" ? ["available_commands_update"] : []);
      expect((await client.prompt("s", "question 3")).text).toBe("answer 3");
    }
  });

  test("only session/resume: it goes on without the past, and without v2's replayFrom", async () => {
    const agent = stored(resume);
    using store = new AcpSessionStore({ createTransport: () => agent.transport });
    expect(await store.resume("s", { replayFrom: { type: "start" } })).toBe("s");
    expect(agent.params("session/resume")).not.toHaveProperty("replayFrom");
    expect(store.getSnapshot()).toMatchObject({ status: "ready", messages: [] });
  });

  test("an agent with neither says so; a replay from elsewhere than the start is refused", async () => {
    using client = new AcpClient(v1Agent({}, () => undefined).transport);
    await client.initialize();
    await expect(client.resumeSession({ sessionId: "s" })).rejects.toThrow(/cannot resume a session/);
    const elsewhere = { type: "message", messageId: "m1" } as never;
    await expect(client.resumeSession({ sessionId: "s", replayFrom: elsewhere })).rejects.toThrow(/from its start/);
  });
});

test("a v1 agent hears that on/off options are fine, and gets their value with its type", async () => {
  const options = (currentValue: unknown) => ({
    configOptions: [{ id: "fast", name: "Fast mode", type: "boolean", currentValue }],
  });
  const agent = v1Agent({}, ({ method, params }) => {
    if (method === "session/new") return { sessionId: "s", ...options(false) };
    // As the v1 schema has it: a boolean only with `type: "boolean"`.
    return params?.type === "boolean" && typeof params.value === "boolean" ? options(params.value) : undefined;
  });
  using store = new AcpSessionStore({ createTransport: () => agent.transport });
  await store.connect();
  expect(agent.params("initialize")).toMatchObject({
    clientCapabilities: { session: { configOptions: { boolean: {} } } },
  });
  await store.setConfigOption("fast", true);
  expect(store.getSnapshot().configOptions[0]!.currentValue).toBe(true);
});

test("closing a session of a v1 agent without session/close cancels its turn", async () => {
  let cancel = () => {};
  const agent = v1Agent({}, async ({ method }) => {
    if (method === "session/new") return { sessionId: "s" };
    if (method === "session/cancel") cancel();
    if (method !== "session/prompt") return undefined;
    await new Promise<void>((resolve) => (cancel = resolve));
    return { stopReason: "cancelled" };
  });
  using client = new AcpClient(agent.transport);
  await client.initialize();
  await client.newSession();
  const turn = client.prompt("s", "refactor everything");
  await client.setConfigOption("s", "x", "y").catch(() => {}); // the prompt is at the agent now
  await client.closeSession("s");
  expect(agent.methods().at(-1)).toBe("session/cancel");
  expect((await turn).stopReason).toBe("cancelled");
  // Nothing to cancel without a turn.
  await client.closeSession("s");
  expect(agent.methods().filter((m) => m === "session/cancel")).toHaveLength(1);
});
