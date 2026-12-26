import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  AcpSessionStore,
  createMemoryTransportPair,
  type AcpTransport,
  type JsonRpcMessage,
} from "../src/index.js";

type Msg = { id?: number; method: string; params?: Record<string, unknown> };

/**
 * An agent without prompt delivery whose connections can be dropped. A prompt "wait" does not end.
 * With `counts` it is started anew with each connection and counts its ids from 1; with `v1` it
 * speaks ACP v1 and has no message ids.
 */
function agent({ keepsSessions = true, unreachable = (): boolean => false, counts = false, v1 = false } = {}) {
  const requests: Msg[] = [];
  let connections = 0;
  let sessions = 0;
  let drop!: (reason: string) => void;
  const createTransport = (): AcpTransport => {
    connections++;
    if (unreachable()) throw new Error("connection refused");
    const [client, side] = createMemoryTransportPair();
    const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
    let turns = 0;
    side.onMessage((raw) => {
      const msg = raw as unknown as Msg;
      const { id, method, params } = msg;
      const update = (u: object) =>
        send({ method: "session/update", params: { sessionId: params?.sessionId, update: u } });
      requests.push(msg);
      if (method === "initialize" && v1) {
        const agentCapabilities = { sessionCapabilities: { resume: {} } };
        send({ id, result: { protocolVersion: 1, agentInfo: { name: "a", version: "1" }, agentCapabilities } });
      } else if (method === "initialize")
        send({ id, result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: { session: {} } } });
      if (method === "session/new") send({ id, result: { sessionId: `s${++sessions}` } });
      if (method === "session/set_config_option") send({ id, result: { configOptions: [] } });
      if (method === "session/resume") {
        if (keepsSessions) send({ id, result: {} });
        else send({ id, error: { code: -32002, message: "No such session" } });
      }
      if (method !== "session/prompt") return;
      const text = (params!.prompt as { text: string }[])[0]!.text;
      const content = { type: "text", text: `ok ${text}` };
      if (v1) {
        update({ sessionUpdate: "agent_message_chunk", content });
        send({ id, result: { stopReason: "end_turn" } });
        return;
      }
      if (counts) {
        turns++;
        send({ id, result: { messageId: `msg_${turns}` } });
        update({ sessionUpdate: "state_update", state: "running" });
        const call = { toolCallId: `call_${turns}`, title: text, status: "completed" };
        update({ sessionUpdate: "tool_call_update", ...call });
        update({ sessionUpdate: "agent_message_chunk", messageId: `a_${turns}`, content });
        update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
        return;
      }
      send({ id, result: { messageId: `u-${text}` } });
      update({ sessionUpdate: "state_update", state: "running" });
      update({ sessionUpdate: "agent_message_chunk", messageId: `a-${text}`, content: { type: "text", text: "ok" } });
      if (text !== "wait") update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    });
    // The memory transport of the client's side closes without a reason: hand one over.
    const listeners = new Set<(reason?: unknown) => void>();
    drop = (reason) => {
      side.close();
      for (const l of listeners) l(reason);
    };
    return {
      send: (m) => client.send(m),
      onMessage: (l) => client.onMessage(l),
      onClose: (l) => (listeners.add(l), () => listeners.delete(l)),
      close: () => client.close(),
    };
  };
  return {
    createTransport,
    requests,
    methods: () => requests.map((r) => r.method),
    drop: (reason: string) => drop(reason),
    connections: () => connections,
  };
}
const texts = (store: AcpSessionStore) => store.getSnapshot().messages.map((m) => m.text);

describe("a store whose connection is lost", () => {
  test("while idle: it says so, and the next message goes on with the session", async () => {
    const a = agent();
    using store = new AcpSessionStore({ createTransport: a.createTransport, sessionParams: { cwd: "/w" } });
    await store.send("one");
    a.drop("bridge restarted");
    expect(store.getSnapshot()).toMatchObject({ status: "error", error: "bridge restarted", sessionId: "s1" });
    await store.send("two");
    expect(store.getSnapshot()).toMatchObject({ status: "ready", error: null, sessionId: "s1" });
    expect(texts(store)).toEqual(["one", "ok", "two", "ok"]);
    expect(a.connections()).toBe(2);
    const resume = a.requests.find((r) => r.method === "session/resume")!.params;
    expect(resume).toMatchObject({ sessionId: "s1", cwd: "/w" });
    expect(resume).not.toHaveProperty("replayFrom");
    expect(a.methods().filter((m) => m === "session/new")).toHaveLength(1);
  });

  test("during a turn: the next message is not refused", async () => {
    const a = agent();
    using store = new AcpSessionStore({ createTransport: a.createTransport });
    const turn = store.send("wait");
    while (texts(store).length < 2) await new Promise((r) => setTimeout(r, 0));
    a.drop("connection reset");
    await turn;
    expect(store.getSnapshot()).toMatchObject({ status: "error", error: "connection reset" });
    await store.send("two");
    expect(store.getSnapshot()).toMatchObject({ status: "ready", error: null });
    expect(texts(store)).toEqual(["wait", "ok", "two", "ok"]);
  });

  test("send() says whether the agent took the message, and none is left waiting", async () => {
    let down = true;
    const a = agent({ unreachable: () => down });
    using store = new AcpSessionStore({ createTransport: a.createTransport });
    expect(await store.send("one")).toBe(false);
    expect(store.getSnapshot()).toMatchObject({ status: "error", pending: [], messages: [] });
    down = false;
    expect(await store.send("two")).toBe(true);
    const turn = store.send("wait");
    while (texts(store).length < 4) await new Promise((r) => setTimeout(r, 0));
    a.drop("connection reset");
    expect(await turn).toBe(true); // it was taken: sending it again would ask twice
  });

  test("an agent without the session any more gets a new one", async () => {
    const a = agent({ keepsSessions: false });
    using store = new AcpSessionStore({ createTransport: a.createTransport });
    await store.send("one");
    a.drop("gone");
    await store.send("two");
    expect(store.getSnapshot()).toMatchObject({ status: "ready", error: null, sessionId: "s2" });
    expect(texts(store)).toEqual(["one", "ok", "two", "ok"]);
  });

  test("message ids that begin again hide no message", async () => {
    for (const options of [{ v1: true }, { v1: true, keepsSessions: false }, { counts: true, keepsSessions: false }]) {
      const a = agent(options);
      using store = new AcpSessionStore({ createTransport: a.createTransport });
      await store.send("one");
      await store.send("two");
      a.drop("restarted");
      await store.send("three");
      await store.send("four");
      const { messages } = store.getSnapshot();
      expect(messages.map((m) => m.text)).toEqual(["one", "two", "three", "four"].flatMap((t) => [t, `ok ${t}`]));
      expect(new Set(messages.map((m) => m.id)).size).toBe(messages.length);
      if (options.counts)
        expect(messages.flatMap((m) => m.toolCalls.map((t) => t.title))).toEqual(["one", "two", "three", "four"]);
    }
  });

  test("right at the end of a turn: the status is an error as well", async () => {
    const a = agent();
    using store = new AcpSessionStore({ createTransport: a.createTransport });
    let ended = false;
    store.subscribe(() => {
      if (ended || !store.getSnapshot().messages.at(-1)?.stopReason) return;
      ended = true;
      queueMicrotask(() => a.drop("connection reset"));
    });
    await store.send("one");
    expect(store.getSnapshot()).toMatchObject({ status: "error", error: "connection reset" });
  });

  test("a failed attempt to reconnect keeps the session for the next one", async () => {
    let down = false;
    const a = agent({ unreachable: () => down });
    using store = new AcpSessionStore({ createTransport: a.createTransport });
    await store.connect();
    a.drop("gone");
    down = true;
    await expect(store.connect()).rejects.toThrow("connection refused");
    down = false;
    expect(await store.connect()).toBe("s1");
  });

  test("the session's options are not set back to the initial ones", async () => {
    const a = agent();
    using store = new AcpSessionStore({
      createTransport: a.createTransport,
      sessionParams: { configOptions: [{ configId: "model", type: "id", value: "first" }] },
    });
    await store.connect();
    a.drop("gone");
    await store.connect();
    expect(a.methods().slice(2)).toEqual(["session/set_config_option", "initialize", "session/resume"]);
    expect(a.requests.at(-1)!.params).not.toHaveProperty("configOptions");
  });
});

test("AcpClient.onClose() reports the loss once, and not dispose()", async () => {
  const a = agent();
  const client = new AcpClient(a.createTransport());
  const reasons: string[] = [];
  client.onClose((err) => reasons.push(err.message));
  await client.initialize();
  expect(client.closed).toBe(false);
  a.drop("reset");
  a.drop("again");
  client.dispose();
  expect(client.closed).toBe(true);
  expect(reasons).toEqual(["reset"]);
  const disposed = new AcpClient(a.createTransport());
  disposed.onClose((err) => reasons.push(err.message));
  disposed.dispose();
  expect(disposed.closed).toBe(true);
  expect(reasons).toHaveLength(1);
});

test("a turn of another client shows as running, also after or around a message that failed", async () => {
  const [client, side] = createMemoryTransportPair();
  const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
  const state = (s: string) => {
    send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "state_update", state: s } } });
    return new Promise((r) => setTimeout(r, 0));
  };
  side.onMessage((raw) => {
    const { id, method } = raw as unknown as Msg;
    const capabilities = { session: { prompt: { delivery: { steer: {} } } } };
    if (method === "initialize")
      send({ id, result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities } });
    if (method === "session/new") send({ id, result: { sessionId: "s" } });
    if (method === "session/prompt") send({ id, error: { code: -32000, message: "Rate limit" } });
  });
  using store = new AcpSessionStore({ createTransport: () => client });
  const now = () => [store.getSnapshot().status, store.getSnapshot().error];
  await store.send("mine");
  expect(now()).toEqual(["error", "Rate limit"]);
  await state("running");
  expect(now()).toEqual(["streaming", null]);
  await store.send("steered");
  expect(now()).toEqual(["streaming", "Rate limit"]);
  await state("idle");
  expect(now()).toEqual(["ready", "Rate limit"]);
});

test("a resume() that breaks off in the replay leaves no messages, as the next one starts a new session", async () => {
  const a = agent();
  let resumed = 0;
  using store = new AcpSessionStore({
    createTransport: () => {
      const transport = a.createTransport();
      return {
        ...transport,
        send(m) {
          if ((m as unknown as Msg).method !== "session/resume" || resumed++) return transport.send(m);
          setTimeout(() => a.drop("closed"), 0);
        },
        onMessage(listener) {
          const update = { sessionUpdate: "user_message", messageId: "u", content: [{ type: "text", text: "old" }] };
          const off = transport.onMessage((m) => {
            listener(m);
            if ((m as { result?: { info?: unknown } }).result?.info && !resumed)
              listener({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "old", update } });
          });
          return off;
        },
      };
    },
  });
  let seen = 0;
  store.subscribe(() => (seen = Math.max(seen, texts(store).length)));
  await expect(store.resume("old")).rejects.toThrow("closed");
  expect(seen).toBe(1);
  expect(store.getSnapshot()).toMatchObject({ status: "error", error: "closed", sessionId: null, messages: [] });
  await store.send("new");
  expect(texts(store)).toEqual(["new", "ok"]);
});
