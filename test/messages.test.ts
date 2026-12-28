import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  AcpSessionStore,
  RESOURCE_META_KEY,
  createMemoryTransportPair,
  type AcpTransport,
  type JsonRpcMessage,
  type PromptTurnSummary,
} from "../src/index.js";

type Send = (message: object) => void;
type Update = (update: object) => void;

/** An agent whose `session/prompt` runs `turn`: an ACP v2 one, or with `v1` an ACP v1 one. */
function agent(turn: (update: Update, prompt: { id: number; count: number; send: Send }) => void, v1 = false) {
  const [client, side] = createMemoryTransportPair();
  const send: Send = (m) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
  const update: Update = (u) => send({ method: "session/update", params: { sessionId: "s", update: u } });
  let count = 0;
  side.onMessage((m) => {
    if (!("method" in m) || !("id" in m)) return;
    const id = m.id as number;
    if (m.method === "initialize") {
      send({
        id,
        result: v1
          ? { protocolVersion: 1, agentInfo: { name: "a", version: "1" }, agentCapabilities: {} }
          : {
              protocolVersion: 2,
              info: { name: "a", version: "1" },
              capabilities: { session: { prompt: { delivery: { steer: {} } } } },
            },
      });
    }
    if (m.method === "session/new") send({ id, result: { sessionId: "s" } });
    if (m.method !== "session/prompt") return;
    count++;
    if (!v1) send({ id, result: { messageId: `u${count}` } });
    turn(update, { id, count, send });
  });
  return client;
}

const text = (t: string) => ({ type: "text", text: t });
const idle = { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" };

async function promptText(transport: AcpTransport): Promise<PromptTurnSummary> {
  using client = new AcpClient(transport);
  await client.initialize();
  await client.newSession();
  return await client.prompt("s", "hi");
}

describe("messages of one turn", () => {
  test("a blank line separates two messages, in the store and in prompt()", async () => {
    for (const { v1, ids } of [
      { v1: false, ids: true },
      { v1: true, ids: true },
      { v1: true, ids: false },
    ]) {
      const turn = (update: Update, { id, send }: { id: number; send: Send }) => {
        const say = (kind: string, messageId: string, t: string) =>
          update({ sessionUpdate: kind, ...(ids ? { messageId } : {}), content: text(t) });
        const tool = (toolCallId: string) =>
          update({
            sessionUpdate: v1 ? "tool_call" : "tool_call_update",
            toolCallId,
            title: "Read a.ts",
            status: "completed",
          });
        say("agent_thought_chunk", "t1", "First ");
        say("agent_thought_chunk", "t1", "thought.");
        say("agent_message_chunk", "m1", "I'll look ");
        say("agent_message_chunk", "m1", "at the test.");
        tool("c1");
        say("agent_thought_chunk", "t2", "Second.");
        say("agent_message_chunk", "m2", "## Cause\n\n```ts\nwait(10)\n```");
        tool("c2");
        say("agent_message_chunk", "m3", "Fixed.");
        if (v1) send({ id, result: { stopReason: "end_turn" } });
        else update(idle);
      };
      const expected = "I'll look at the test.\n\n## Cause\n\n```ts\nwait(10)\n```\n\nFixed.";
      using store = new AcpSessionStore({ createTransport: () => agent(turn, v1) });
      await store.send("Fix it");
      const answer = store.getSnapshot().messages.at(-1)!;
      expect(answer.text).toBe(expected);
      expect(answer.thoughts).toBe("First thought.\n\nSecond.");
      const summary = await promptText(agent(turn, v1));
      expect(summary.text).toBe(expected);
      expect(summary.thoughts).toBe("First thought.\n\nSecond.");
    }
  });

  test("chunks of two messages may come mixed", async () => {
    const turn = (update: Update) => {
      const say = (messageId: string, t: string) =>
        update({ sessionUpdate: "agent_message_chunk", messageId, content: text(t) });
      say("m1", "one ");
      say("m2", "three");
      say("m1", "two");
      say("m2", " four");
      update(idle);
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn) });
    await store.send("go");
    expect(store.getSnapshot().messages.at(-1)!.text).toBe("one two\n\nthree four");
    expect((await promptText(agent(turn))).text).toBe("one two\n\nthree four");
  });

  test("a full message replaces what came before for its id; without content it changes nothing", async () => {
    const image = (data: string) => ({ type: "image", mimeType: "image/png", data });
    const turn = (update: Update) => {
      const full = (sessionUpdate: string, messageId: string, content?: object[] | null) =>
        update({ sessionUpdate, messageId, ...(content !== undefined ? { content } : {}) });
      full("user_message", "u1", [text("my key is sk-123")]);
      full("user_message", "u1", [text("my key is [removed]")]);
      full("user_message", "u1");
      update({ sessionUpdate: "state_update", state: "running" });
      update({ sessionUpdate: "agent_thought_chunk", messageId: "t1", content: text("Hmn") });
      full("agent_thought", "t1", [text("Hmm")]);
      update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("Drft") });
      full("agent_message", "m1", [text("Final text."), image("bmV3")]);
      full("agent_message", "m1");
      full("agent_message", "m2", [text("First version."), image("b2xk")]);
      full("agent_message", "m2", [text("Second version.")]);
      update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: text(" More.") });
      full("agent_message", "m3", [text("Taken back.")]);
      full("agent_message", "m3", null);
      update(idle);
    };
    const expected = {
      text: "Final text.\n\nSecond version. More.",
      thoughts: "Hmm",
      images: [{ data: "bmV3", mimeType: "image/png" }],
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn) });
    await store.send("my key is sk-123");
    const { messages } = store.getSnapshot();
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(messages[0]!.text).toBe("my key is [removed]");
    expect(messages[1]).toMatchObject(expected);
    expect(await promptText(agent(turn))).toMatchObject(expected);
  });

  test("a message can be corrected after its turn; a later turn with the same ids stays apart", async () => {
    const turn = (update: Update, { count }: { count: number }) => {
      if (count === 2) update({ sessionUpdate: "agent_message", messageId: "m0", content: [text("corrected")] });
      update({ sessionUpdate: "agent_message_chunk", messageId: count === 1 ? "m0" : "m1", content: text("answer") });
      if (count === 2) update({ sessionUpdate: "agent_message_chunk", messageId: "m0", content: text("again m0") });
      update(idle);
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn) });
    await store.send("one");
    await store.send("two");
    expect(store.getSnapshot().messages.map((m) => m.text)).toEqual(["one", "corrected", "two", "answer\n\nagain m0"]);
  });

  test("a whole message of a running turn never replaces one of an earlier turn", async () => {
    for (const messageId of ["m1", undefined]) {
      const turn = (update: Update, { count }: { count: number }) => {
        update({ sessionUpdate: "state_update", state: "running" });
        update({ sessionUpdate: "agent_thought", messageId, content: [text(`thought ${count}`)] });
        update({ sessionUpdate: "agent_message", messageId, content: [text(`draft ${count}`)] });
        update({ sessionUpdate: "agent_message", messageId, content: [text(`answer ${count}`)] });
        update(idle);
        // After the turn it is still a correction, of the newest message with the id.
        if (messageId) update({ sessionUpdate: "agent_message", messageId, content: [text(`Answer ${count}`)] });
      };
      using store = new AcpSessionStore({ createTransport: () => agent(turn) });
      await store.send("one");
      await store.send("two");
      const a = messageId ? "Answer" : "answer";
      expect(store.getSnapshot().messages.map((m) => m.text)).toEqual(["one", `${a} 1`, "two", `${a} 2`]);
      expect(store.getSnapshot().messages.map((m) => m.thoughts)).toEqual(["", "thought 1", "", "thought 2"]);
    }
  });

  test("an echo of the user's message keeps its resources as resources", async () => {
    const turn = (update: Update) => {
      const context = 'file:///a.txt\n<context ref="file:///a.txt">\nlong text\n</context>';
      update({ sessionUpdate: "user_message", messageId: "u1", content: [text("look"), text(context)] });
      update(idle);
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn) });
    await store.send([
      { type: "text", text: "look" },
      { type: "resource_link", uri: "file:///a.txt", name: "A" },
    ]);
    const [message] = store.getSnapshot().messages;
    expect(message!.text).toBe("look");
    expect(message!.resources).toEqual([{ uri: "file:///a.txt", name: "A" }]);
  });

  test("an echo that lacks images and marks keeps those of the message that was sent", async () => {
    const image = { type: "image" as const, mimeType: "image/png", data: "aW1n" };
    const inlined = "[Resource: a <x:a>]\nlong text";
    let echo: object[] = [text("look at this"), text(inlined)];
    const turn = (update: Update, { count }: { count: number }) => {
      update({ sessionUpdate: "user_message", messageId: `u${count}`, content: echo });
      update(idle);
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn) });
    const sent = [
      { type: "text" as const, text: "look at this" },
      { type: "text" as const, text: inlined, _meta: { [RESOURCE_META_KEY]: { uri: "x:a", name: "a" } } },
      image,
    ];
    await store.send(sent);
    const own = { text: "look at this", images: [{ data: "aW1n", mimeType: "image/png" }] };
    expect(store.getSnapshot().messages[0]).toMatchObject({ ...own, resources: [{ uri: "x:a", name: "a" }] });
    // Other text is new content, not an echo.
    echo = [text("look at [removed]")];
    await store.send(sent);
    const changed = store.getSnapshot().messages[1]!;
    expect(changed).toMatchObject({ text: "look at [removed]", images: [] });
    expect(changed.resources).toBeUndefined();
  });
});

describe("tool call updates that come late", () => {
  const calls = (store: AcpSessionStore) =>
    store.getSnapshot().messages.map((m) => [m.role, ...m.toolCalls.map((t) => `${t.title}: ${t.status}`)]);
  const start = {
    sessionUpdate: "tool_call_update",
    toolCallId: "t1",
    title: "npm run build",
    kind: "execute",
    rawInput: { command: "npm run build" },
    status: "in_progress",
  };

  test("after the end of the turn they change the call where it is", async () => {
    let later!: Update;
    const turn = (update: Update) => {
      later = update;
      update(start);
      update({ ...idle, background: [{ type: "tool_call", toolCallId: "t1" }] });
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn) });
    await store.send("build");
    const block = (t: string) => ({ type: "content", content: text(t) });
    later({ sessionUpdate: "tool_call_content_chunk", toolCallId: "t1", content: block("built") });
    later({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: "t1",
      content: { type: "diff", changes: [{ operation: "add", path: "/w/out.js" }] },
    });
    later({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    await new Promise((r) => setTimeout(r, 0));
    expect(calls(store)).toEqual([["user"], ["assistant", "npm run build: completed"]]);
    const [call] = store.getSnapshot().messages[1]!.toolCalls;
    expect(call).toMatchObject({ rawInput: { command: "npm run build" }, content: [text("built")] });
    expect(call!.diffs).toHaveLength(1);
    expect(store.getSnapshot().messages[1]!.stopReason).toBe("end_turn");
  });

  test("after a steered message too, and the answer goes below that message", async () => {
    const turn = (update: Update, { count }: { count: number }) => {
      update({ sessionUpdate: "state_update", state: "running" });
      if (count === 1) {
        update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("Building") });
        update(start);
        return;
      }
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
      update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: text("Done.") });
      update(idle);
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn) });
    const first = store.send("build");
    while (store.getSnapshot().messages.length < 2) await new Promise((r) => setTimeout(r, 0));
    await store.send("use npm ci", { delivery: "steer" });
    await first;
    expect(calls(store)).toEqual([["user"], ["assistant", "npm run build: completed"], ["user"], ["assistant"]]);
    expect(store.getSnapshot().messages.map((m) => m.text)).toEqual(["build", "Building", "use npm ci", "Done."]);
  });

  test("a turn that ends without output after a steered message ends with the message before it", async () => {
    const turn = (update: Update, { count }: { count: number }) => {
      if (count === 1) return update(start);
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
      update(idle);
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn) });
    const first = store.send("build");
    while (store.getSnapshot().messages.length < 2) await new Promise((r) => setTimeout(r, 0));
    await store.send("and stop then", { delivery: "steer" });
    await first;
    expect(calls(store)).toEqual([["user"], ["assistant", "npm run build: completed"], ["user"]]);
    expect(store.getSnapshot().messages[1]!.stopReason).toBe("end_turn");
  });

  test("an id used again for a new call in a later turn starts that call there", async () => {
    const turn = (update: Update) => {
      update(start);
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
      update(idle);
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn) });
    await store.send("one");
    await store.send("two");
    const call = "npm run build: completed";
    expect(calls(store)).toEqual([["user"], ["assistant", call], ["user"], ["assistant", call]]);
  });

  test("a v1 tool_call starts a new call in a later turn, whatever its status and the earlier one's", async () => {
    for (const { status, left } of [
      { status: "completed", left: false },
      { status: undefined, left: false },
      { status: "in_progress", left: true },
    ]) {
      const turn = (update: Update, { id, count, send }: { id: number; count: number; send: Send }) => {
        const cancelled = left && count === 1;
        update({ sessionUpdate: "tool_call", toolCallId: "call_1", title: `Read ${count}`, ...(status && { status }) });
        if (!cancelled) update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" });
        send({ id, result: { stopReason: cancelled ? "cancelled" : "end_turn" } });
      };
      using store = new AcpSessionStore({ createTransport: () => agent(turn, true) });
      await store.send("one");
      await store.send("two");
      const first = `Read 1: ${left ? "in_progress" : "completed"}`;
      expect(calls(store)).toEqual([["user"], ["assistant", first], ["user"], ["assistant", "Read 2: completed"]]);
    }
  });
});

describe("updates right behind the session/new answer", () => {
  const option = (currentValue: string) => [
    {
      configId: "mode",
      name: "Mode",
      type: "select",
      currentValue,
      options: ["ask", "code"].map((value) => ({ value, name: value })),
    },
  ];
  /** Sends the updates in the same tick as its answer to `session/new`. */
  function earlyAgent() {
    const [client, side] = createMemoryTransportPair();
    const send: Send = (m) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
    const update = (sessionId: string, u: object) =>
      send({ method: "session/update", params: { sessionId, update: u } });
    side.onMessage((m) => {
      if (!("method" in m) || !("id" in m)) return;
      const { id, method } = m;
      if (method === "initialize")
        send({ id, result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: { session: {} } } });
      if (method === "session/set_config_option")
        send({ id, result: { configOptions: option((m.params as { value: string }).value) } });
      if (method !== "session/new") return;
      send({ id, result: { sessionId: "s", configOptions: option("ask"), availableCommands: [] } });
      const command = { type: "command", name: "review", description: "Review" };
      update("other", { sessionUpdate: "usage_update", used: 9, size: 10 });
      update("s", { sessionUpdate: "available_commands_update", availableCommands: [command] });
      update("s", { sessionUpdate: "config_option_update", configOptions: option("code") });
      update("s", { sessionUpdate: "usage_update", used: 1200, size: 200000 });
    });
    return client;
  }

  test("they are applied once the session is known", async () => {
    const seen: string[] = [];
    using store = new AcpSessionStore({
      createTransport: earlyAgent,
      onUpdate: (u) => seen.push(u.sessionUpdate),
    });
    await store.connect();
    const snapshot = store.getSnapshot();
    expect(snapshot.configOptions[0]!.currentValue).toBe("code");
    expect(snapshot.context).toMatchObject({ used: 1200, size: 200000 });
    expect(snapshot.availableCommands.map((c) => c.name)).toEqual(["review"]);
    expect(snapshot.status).toBe("ready");
    expect(seen).toEqual(["available_commands_update", "config_option_update", "usage_update"]);
  });

  test("an initial option set after them stays", async () => {
    using store = new AcpSessionStore({
      createTransport: earlyAgent,
      sessionParams: { configOptions: [{ configId: "mode", type: "id", value: "ask" }] },
    });
    await store.connect();
    expect(store.getSnapshot().configOptions[0]!.currentValue).toBe("ask");
    expect(store.getSnapshot().context).toMatchObject({ used: 1200 });
  });

  test("'running' counts as a turn only once the agent shows something", async () => {
    let update!: Update;
    const running = { sessionUpdate: "state_update", state: "running" };
    const createTransport = () => {
      const [client, side] = createMemoryTransportPair();
      const send: Send = (m) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
      update = (u) => send({ method: "session/update", params: { sessionId: "s", update: u } });
      side.onMessage((m) => {
        if (!("method" in m) || !("id" in m)) return;
        const { id, method } = m;
        if (method === "initialize")
          send({ id, result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: {} } });
        if (method === "session/new") {
          send({ id, result: { sessionId: "s" } });
          update(running);
        }
        if (method !== "session/prompt") return;
        send({ id, result: { messageId: "u1" } });
        update(running);
        update(idle);
      });
      return client;
    };
    const greeting = { sessionUpdate: "agent_message_chunk", messageId: "m0", content: text("Welcome") };
    for (const greets of [false, true]) {
      using store = new AcpSessionStore({ createTransport });
      await store.connect();
      expect(store.getSnapshot().status).toBe("ready");
      if (greets) {
        update(greeting);
        await new Promise((r) => setTimeout(r, 0));
        expect(store.getSnapshot().status).toBe("streaming");
        update(idle);
        await new Promise((r) => setTimeout(r, 0));
      }
      await store.send("hi");
      expect(store.getSnapshot()).toMatchObject({ status: "ready", error: null });
      expect(store.getSnapshot().messages.map((m) => m.text)).toEqual(greets ? ["Welcome", "hi"] : ["hi"]);
    }
  });
});

describe("notices and compaction", () => {
  const notice = (title: string, extra: object = {}) => ({
    sessionUpdate: "notice",
    severity: "warning",
    title,
    ...extra,
  });

  test("a notice stays until it is closed, and the same one counts up", async () => {
    const turn = (update: Update) => {
      update(notice("MCP server unavailable", { description: "Continuing without it." }));
      update(notice("Stop says: done", { severity: "info" }));
      update(notice("MCP server unavailable", { description: "Continuing without it." }));
      update({ sessionUpdate: "notice", severity: "_loud", title: "Another kind", description: null });
      // No description, however it is said, is the same notice.
      update({ sessionUpdate: "notice", severity: "_loud", title: "Another kind", description: "" });
      // Not a notice at all.
      update({ sessionUpdate: "notice", severity: "info" });
      update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: text("Hello") });
      update(idle);
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn) });
    await store.send("hi");
    const { notices, messages } = store.getSnapshot();
    expect(notices.map(({ severity, title, description, count }) => ({ severity, title, description, count }))).toEqual(
      [
        { severity: "warning", title: "MCP server unavailable", description: "Continuing without it.", count: 2 },
        { severity: "info", title: "Stop says: done", description: undefined, count: 1 },
        { severity: "_loud", title: "Another kind", description: undefined, count: 2 },
      ],
    );
    // Not part of the conversation.
    expect(messages.map((m) => m.text)).toEqual(["hi", "Hello"]);
    store.dismissNotice(notices[0]!.id);
    expect(store.getSnapshot().notices.map((n) => n.title)).toEqual(["Stop says: done", "Another kind"]);
  });

  test("only the newest notices are kept", async () => {
    const turn = (update: Update) => {
      for (let i = 1; i <= 7; i++) update(notice(`Notice ${i}`));
      update(idle);
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn) });
    await store.send("hi");
    expect(store.getSnapshot().notices.map((n) => n.title)).toEqual([3, 4, 5, 6, 7].map((i) => `Notice ${i}`));
  });

  test("a compaction is one entry at its place: updates and summary chunks change it", async () => {
    for (const v1 of [false, true]) {
      const turn = (update: Update, { id, send }: { id: number; send: Send }) => {
        const say = (messageId: string, t: string) =>
          update({ sessionUpdate: "agent_message_chunk", messageId, content: text(t) });
        const compaction = (extra: object) =>
          update({ sessionUpdate: "compaction_update", compactionId: "c1", ...extra });
        const chunk = (t: string) =>
          update({ sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: text(t) });
        say("m1", "Before.");
        compaction({ status: "in_progress" });
        chunk("## Kept\n\n");
        chunk("The plan.");
        compaction({ status: "completed" });
        say("m2", "After.");
        if (v1) send({ id, result: { stopReason: "end_turn" } });
        else update(idle);
      };
      using store = new AcpSessionStore({ createTransport: () => agent(turn, v1) });
      await store.send("hi");
      const { compactions, messages } = store.getSnapshot();
      // What the agent says after it is a message of its own, behind it.
      expect(messages.map((m) => m.text)).toEqual(["hi", "Before.", "After."]);
      expect(compactions).toHaveLength(1);
      expect(compactions[0]).toMatchObject({
        id: "c1",
        status: "completed",
        summary: "## Kept\n\nThe plan.",
        after: messages[1]!.id,
      });
    }
  });

  test("a summary replaces the chunks before it, null clears, and a failure keeps its error", async () => {
    const seen: object[] = [];
    const turn = (update: Update) => {
      const compaction = (compactionId: string, extra: object) =>
        update({ sessionUpdate: "compaction_update", compactionId, ...extra });
      update({ sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: text("draft") });
      compaction("c1", { status: "completed", summary: [text("Final "), text("summary.")] });
      update({ sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: text(" More.") });
      compaction("c2", { status: "failed", error: "No room", summary: [text("gone")] });
      // A patch: what is left out stays, null clears, a status of null is in progress again.
      compaction("c2", { summary: null });
      compaction("c3", { status: "_paused" });
      compaction("c3", { status: null });
      // Not what the protocol says: nothing breaks, nothing is added.
      update({ sessionUpdate: "compaction_summary_chunk", compactionId: "c3" });
      compaction("c3", { summary: "text" });
      update(idle);
    };
    using store = new AcpSessionStore({ createTransport: () => agent(turn), onUpdate: (u) => void seen.push(u) });
    await store.send("hi");
    const { compactions, messages } = store.getSnapshot();
    expect(compactions.map(({ id, status, summary, error, after }) => ({ id, status, summary, error, after }))).toEqual(
      [
        { id: "c1", status: "completed", summary: "Final summary. More.", error: undefined, after: messages[0]!.id },
        { id: "c2", status: "failed", summary: "", error: "No room", after: messages[0]!.id },
        { id: "c3", status: "in_progress", summary: "", error: undefined, after: messages[0]!.id },
      ],
    );
    expect(seen.length).toBeGreaterThan(6);
  });
});
