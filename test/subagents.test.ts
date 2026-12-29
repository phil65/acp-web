import { describe, expect, test } from "bun:test";
import { AcpSessionStore, createMemoryTransportPair, type JsonRpcMessage } from "../src/index.js";

type Msg = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };

const text = (t: string) => ({ type: "text", text: t });
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** An agent under the test's control: it answers the setup requests, `up` sends an update. */
function agent({ version = 2, onResume }: { version?: 1 | 2; onResume?: (up: Up) => void } = {}) {
  const received: Msg[] = [];
  let side = createMemoryTransportPair()[1];
  const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
  const up: Up = (sessionId, sessionUpdate, fields = {}) =>
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
  const createTransport = () => {
    const [client, next] = createMemoryTransportPair();
    side = next;
    side.onMessage((raw) => {
      const msg = raw as Msg;
      received.push(msg);
      const { id, method } = msg;
      if (method === "initialize")
        send({
          id,
          result:
            version === 2
              ? { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: { session: { resume: {} } } }
              : {
                  protocolVersion: 1,
                  agentInfo: { name: "a", version: "1" },
                  agentCapabilities: { loadSession: true },
                },
        });
      if (method === "session/new") send({ id, result: { sessionId: "root" } });
      if (method === "session/resume" || method === "session/load") {
        onResume?.(up);
        send({ id, result: {} });
      }
      if (method === "session/prompt" && version === 2) send({ id, result: { messageId: `u${id}` } });
    });
    return client;
  };
  return { createTransport, received, up, send, close: () => side.close() };
}
type Up = (sessionId: string, sessionUpdate: string, fields?: object) => void;

const child = (store: AcpSessionStore, id = "c1") => store.getSnapshot().subagents.find((s) => s.sessionId === id)!;
const texts = (messages: readonly { role: string; text: string }[]) => messages.map((m) => `${m.role}: ${m.text}`);

describe("subagents of a v2 agent", () => {
  async function connected() {
    const a = agent();
    const store = new AcpSessionStore({ createTransport: a.createTransport });
    await store.connect();
    return { ...a, store };
  }

  test("their work is a conversation of its own", async () => {
    const { store, up } = await connected();
    up("root", "agent_message", { messageId: "m1", content: [text("I'll ask someone.")] });
    up("root", "subagent_update", {
      sessionId: "c1",
      title: "Investigator",
      description: "Finds bugs.",
      capabilities: { cancel: {} },
    });
    const ends = { senderSessionId: "root", recipientSessionId: "c1" };
    up("root", "session_message", { messageId: "t1", ...ends, content: [text("Find the bug")] });
    up("c1", "session_message", { messageId: "t1", ...ends });
    up("c1", "session_message_chunk", { messageId: "t1", content: text("Find ") });
    up("c1", "session_message_chunk", { messageId: "t1", content: text("the bug") });
    up("c1", "state_update", { state: "running" });
    // The same ids as in the session above it.
    up("c1", "agent_message", { messageId: "m1", content: [text("Looking.")] });
    up("c1", "tool_call_update", { toolCallId: "x", title: "Read", status: "in_progress" });
    up("root", "tool_call_update", { toolCallId: "x", title: "Wait", content: [{ type: "session", sessionId: "c1" }] });
    await tick();
    const { messages, subagents } = store.getSnapshot();
    expect(texts(messages)).toEqual(["assistant: I'll ask someone.", "session: Find the bug", "assistant: "]);
    expect(messages[2]!.toolCalls[0]!.sessions).toEqual(["c1"]);
    expect(subagents).toHaveLength(1);
    expect(subagents[0]).toMatchObject({
      parentSessionId: "root",
      title: "Investigator",
      description: "Finds bugs.",
      cancellable: true,
      state: { state: "running" },
      after: messages[0]!.id,
    });
    expect(texts(subagents[0]!.messages)).toEqual(["session: Find the bug", "assistant: Looking."]);
    expect(subagents[0]!.messages[0]).toMatchObject(ends);
    expect(subagents[0]!.messages[1]!.toolCalls.map((t) => t.title)).toEqual(["Read"]);

    // The state comes twice; fields left out stay, `null` clears.
    const idle = { state: "idle", stopReason: "end_turn" };
    up("c1", "state_update", idle);
    up("root", "subagent_update", { sessionId: "c1", title: null, state: idle });
    await tick();
    expect(child(store)).toMatchObject({ title: null, description: "Finds bugs.", cancellable: true, state: idle });
    expect(child(store).messages[1]!.stopReason).toBe("end_turn");
    store.dispose();
  });

  test("only what was announced counts, and nobody moves", async () => {
    const { store, up } = await connected();
    up("c1", "agent_message", { messageId: "m", content: [text("too early")] });
    up("root", "subagent_update", { sessionId: "c1", title: "A" });
    up("c1", "subagent_update", { sessionId: "c2", title: "B" });
    up("c2", "agent_message", { messageId: "m", content: [text("deep")] });
    up("root", "subagent_update", { sessionId: "c2", title: "moved" });
    up("c1", "subagent_update", { sessionId: "root", title: "a circle" });
    up("c1", "subagent_update", { sessionId: "c1", title: "itself" });
    await tick();
    expect(store.getSnapshot().subagents.map((s) => [s.sessionId, s.parentSessionId, s.title])).toEqual([
      ["c1", "root", "A"],
      ["c2", "c1", "B"],
    ]);
    expect(child(store).messages).toEqual([]);
    expect(texts(child(store, "c2").messages)).toEqual(["assistant: deep"]);
    expect(store.getSnapshot().messages).toEqual([]);
    store.dispose();
  });

  test("only one that allows it is cancelled; its open calls are then cancelled too", async () => {
    const { store, up, received } = await connected();
    up("root", "subagent_update", { sessionId: "c1" });
    up("c1", "state_update", { state: "running" });
    up("c1", "tool_call_update", { toolCallId: "x", title: "Test", status: "in_progress" });
    up("c1", "tool_call_update", { toolCallId: "bg", title: "Watch", status: "in_progress" });
    await tick();
    await store.cancelSubagent("c1");
    await store.cancelSubagent("nobody");
    up("root", "subagent_update", { sessionId: "c1", capabilities: { cancel: {} } });
    await tick();
    await store.cancelSubagent("c1");
    await tick();
    expect(received.filter((m) => m.method === "session/cancel").map((m) => m.params)).toEqual([{ sessionId: "c1" }]);
    const background = [{ type: "tool_call", toolCallId: "bg" }];
    up("c1", "state_update", { state: "idle", stopReason: "cancelled", background });
    await tick();
    const statuses = () => child(store).messages.flatMap((m) => m.toolCalls.map((t) => [t.toolCallId, t.status]));
    expect(statuses()).toEqual([
      ["x", "cancelled"],
      ["bg", "in_progress"],
    ]);
    // The agent may still say how the call went.
    up("c1", "tool_call_update", { toolCallId: "x", status: "in_progress" });
    up("c1", "tool_call_update", { toolCallId: "x", status: "failed" });
    await tick();
    expect(statuses()).toEqual([
      ["x", "failed"],
      ["bg", "in_progress"],
    ]);
    store.dispose();
  });

  test("a lost connection leaves open what became of them", async () => {
    const { store, up, close } = await connected();
    up("root", "subagent_update", { sessionId: "c1", title: "A", capabilities: { cancel: {} } });
    up("c1", "state_update", { state: "running" });
    up("c1", "tool_call_update", { toolCallId: "x", title: "Test", status: "in_progress" });
    await tick();
    close();
    await tick();
    expect(child(store)).toMatchObject({ state: null, cancellable: false });
    expect(child(store).messages[0]!.toolCalls[0]!.status).toBe("in_progress");
    store.dispose();
  });

  test("they go on after a reconnect, also when the first attempt failed", async () => {
    const a = agent();
    let down = false;
    const createTransport = () => {
      if (down) throw new Error("down");
      return a.createTransport();
    };
    const store = new AcpSessionStore({ createTransport });
    await store.connect();
    a.up("root", "subagent_update", { sessionId: "c1", title: "A" });
    a.up("c1", "agent_message", { messageId: "m", content: [text("before")] });
    await tick();
    a.close();
    await tick();
    down = true;
    await expect(store.connect()).rejects.toThrow("down");
    down = false;
    await store.connect();
    a.up("root", "subagent_update", { sessionId: "c1", state: { state: "running" } });
    a.up("c1", "agent_message", { messageId: "n", content: [text("after")] });
    await tick();
    expect(child(store)).toMatchObject({ title: "A", state: { state: "running" } });
    expect(texts(child(store).messages)).toEqual(["assistant: before", "assistant: after"]);
    store.dispose();
  });

  test("a tool call may name its session before the call itself comes", async () => {
    const { store, up } = await connected();
    up("root", "tool_call_content_chunk", { toolCallId: "x", content: { type: "session", sessionId: "c1" } });
    up("root", "tool_call_update", { toolCallId: "x", title: "Ask" });
    await tick();
    expect(store.getSnapshot().messages[0]!.toolCalls).toMatchObject([{ title: "Ask", sessions: ["c1"] }]);
    store.dispose();
  });

  test("a replay says what was, not what is", async () => {
    const { createTransport } = agent({
      onResume: (up) => {
        const state = { state: "running" };
        up("root", "subagent_update", { sessionId: "c1", title: "A", capabilities: { cancel: {} }, state });
        up("c1", "subagent_update", { sessionId: "c2", title: "B", state });
        up("c1", "agent_message", { messageId: "m", content: [text("before")] });
        up("root", "replay_complete");
        up("c1", "subagent_update", { sessionId: "c2", state });
        up("c1", "replay_complete");
        up("c1", "subagent_update", { sessionId: "c2", state: { state: "idle" } });
      },
    });
    const store = new AcpSessionStore({ createTransport });
    await store.resume("root", { replayFrom: { type: "start" } });
    expect(child(store)).toMatchObject({ title: "A", state: null, cancellable: false });
    expect(texts(child(store).messages)).toEqual(["assistant: before"]);
    expect(child(store, "c2").state).toEqual({ state: "idle" });
    store.dispose();
  });
});

describe("subagents of a v1 agent", () => {
  test("are asked for; their state comes with their parent's updates", async () => {
    const { createTransport, received, up, send } = agent({ version: 1 });
    const asked: string[] = [];
    const store = new AcpSessionStore({
      createTransport,
      clientOptions: {
        onPermissionRequest: ({ sessionId }, { signal }) =>
          new Promise((resolve) => {
            asked.push(sessionId);
            signal.addEventListener("abort", () => resolve({ outcome: { outcome: "cancelled" } }));
          }),
      },
    });
    await store.connect();
    expect(received[0]!.params!.clientCapabilities).toMatchObject({ subagents: {} });
    up("root", "subagent_update", { sessionId: "c1", title: "A", state: { state: "running" } });
    up("c1", "tool_call", { toolCallId: "x", title: "Test", status: "pending" });
    const options = [{ optionId: "y", name: "Yes", kind: "allow_once" }];
    const params = { sessionId: "c1", toolCall: { toolCallId: "x" }, options };
    send({ id: 77, method: "session/request_permission", params });
    await tick();
    expect(asked).toEqual(["c1"]);
    expect(child(store).state).toEqual({ state: "running" });
    // It was cancelled together with its parent: nobody needs its question any more.
    up("root", "subagent_update", { sessionId: "c1", state: { state: "idle", stopReason: "cancelled" } });
    await tick();
    expect(received.find((m) => m.id === 77 && !m.method)!.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(child(store).messages[0]!.toolCalls[0]!.status).toBe("cancelled");
    store.dispose();
  });

  test("what the parent says after the announcement comes behind it", async () => {
    const { createTransport, up } = agent({ version: 1 });
    const store = new AcpSessionStore({ createTransport });
    await store.connect();
    up("root", "agent_message_chunk", { content: text("I'll ask someone.") });
    up("root", "subagent_update", { sessionId: "c1", title: "A" });
    up("root", "agent_message_chunk", { content: text("Mean") });
    up("root", "subagent_update", { sessionId: "c1", title: "B" });
    up("root", "agent_message_chunk", { content: text("while.") });
    await tick();
    const { messages } = store.getSnapshot();
    expect(texts(messages)).toEqual(["assistant: I'll ask someone.", "assistant: Meanwhile."]);
    expect(child(store).after).toBe(messages[0]!.id);
    store.dispose();
  });

  test("a question that crosses its cancel is not shown; one of its next work is", async () => {
    const { createTransport, received, up, send } = agent({ version: 1 });
    const asked: string[] = [];
    const store = new AcpSessionStore({
      createTransport,
      clientOptions: {
        onPermissionRequest: async ({ title }) => {
          asked.push(title);
          return { outcome: { outcome: "selected", optionId: "y" } };
        },
      },
    });
    await store.connect();
    const options = [{ optionId: "y", name: "Yes", kind: "allow_once" }];
    const ask = (id: number, title: string) =>
      send({
        id,
        method: "session/request_permission",
        params: { sessionId: "c1", toolCall: { toolCallId: title, title }, options },
      });
    const state = (state: object) => up("root", "subagent_update", { sessionId: "c1", state });
    up("root", "subagent_update", { sessionId: "c1", capabilities: { cancel: {} }, state: { state: "running" } });
    await tick();
    await store.cancelSubagent("c1");
    ask(1, "late");
    await tick();
    expect(received.find((m) => m.id === 1 && !m.method)!.result).toEqual({ outcome: { outcome: "cancelled" } });
    state({ state: "idle", stopReason: "cancelled" });
    // A cancel that finds nothing to cancel says nothing about what comes later.
    await tick();
    await store.cancelSubagent("c1");
    state({ state: "running" });
    ask(2, "next");
    await tick();
    expect(asked).toEqual(["next"]);
    store.dispose();
  });

  const past = (up: Up) => {
    const known = { sessionId: "c1", title: "A", capabilities: { cancel: {} }, state: { state: "running" } };
    up("root", "subagent_update", known);
    up("c1", "session_message", { messageId: "t", content: [text("Do it")] });
    up("c1", "agent_message_chunk", { content: text("Did it") });
  };

  test("session/load: the answer ends their past", async () => {
    const { createTransport, up } = agent({ version: 1, onResume: past });
    const store = new AcpSessionStore({ createTransport });
    await store.resume("root", { replayFrom: { type: "start" } });
    expect(child(store)).toMatchObject({ title: "A", state: null, cancellable: false });
    expect(texts(child(store).messages)).toEqual(["session: Do it", "assistant: Did it"]);
    up("root", "subagent_update", { sessionId: "c1", capabilities: { cancel: {} }, state: { state: "running" } });
    await tick();
    expect(child(store)).toMatchObject({ state: { state: "running" }, cancellable: true });
    up("c1", "agent_message_chunk", { content: text("More") });
    await tick();
    expect(texts(child(store).messages)).toEqual(["session: Do it", "assistant: Did it", "assistant: More"]);
    store.dispose();
  });

  test("without a replay, only that they are there", async () => {
    const { createTransport, up } = agent({ version: 1, onResume: past });
    const store = new AcpSessionStore({ createTransport });
    await store.resume("root");
    expect(child(store)).toMatchObject({ title: "A", state: null, cancellable: false, messages: [] });
    up("c1", "agent_message_chunk", { content: text("Again") });
    await tick();
    expect(texts(child(store).messages)).toEqual(["assistant: Again"]);
    store.dispose();
  });
});
