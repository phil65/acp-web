import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  AcpSessionStore,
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
});
