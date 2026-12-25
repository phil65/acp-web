import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { AcpClient, AcpSessionStore, createMemoryTransportPair, type JsonRpcMessage } from "../src/index.js";

const initialize = { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: { session: {} } };

/** An agent that answers a prompt with "Done.", all in one go. */
function agent() {
  const [transport, side] = createMemoryTransportPair();
  const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
  side.onMessage((raw) => {
    const { id, method } = raw as { id?: number; method?: string };
    if (method === "initialize") send({ id, result: initialize });
    if (method === "session/new") send({ id, result: { sessionId: "s" } });
    if (method !== "session/prompt") return;
    send({ id, result: { messageId: "u1" } });
    for (const update of [
      { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Done." } },
      { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
    ])
      send({ method: "session/update", params: { sessionId: "s", update } });
  });
  return transport;
}

describe("a listener that throws", () => {
  const report = spyOn(console, "error");
  afterEach(() => void report.mockReset());
  const bug = () => {
    throw new Error("a mistake in the page");
  };

  test("does not keep prompt() from settling, and its error is reported", async () => {
    for (const where of ["onUpdate", "onInserted", "client.onUpdate"]) {
      report.mockReset().mockImplementation(() => {});
      using client = new AcpClient(agent());
      await client.initialize();
      await client.newSession();
      let heard = 0;
      if (where === "client.onUpdate") client.onUpdate(bug);
      client.onUpdate(() => heard++);
      const summary = await client.prompt("s", "hi", {
        ...(where === "onUpdate" ? { onUpdate: bug } : {}),
        ...(where === "onInserted" ? { onInserted: bug } : {}),
      });
      expect(summary).toMatchObject({ text: "Done.", stopReason: "end_turn" });
      expect(heard).toBe(2);
      expect(report).toHaveBeenCalledTimes(where === "onInserted" ? 1 : 2);
    }
  });

  test("does not keep an update from the store", async () => {
    report.mockImplementation(() => {});
    using store = new AcpSessionStore({ createTransport: agent, onUpdate: bug });
    await store.send("hi");
    expect(store.getSnapshot().status).toBe("ready");
    expect(store.getSnapshot().messages.at(-1)).toMatchObject({ text: "Done.", stopReason: "end_turn" });
    expect(report).toHaveBeenCalledTimes(2);
  });

  test("does not keep a subscriber's store from ending the turn", async () => {
    report.mockImplementation(() => {});
    using store = new AcpSessionStore({ createTransport: agent });
    let heard = 0;
    store.subscribe(bug);
    store.subscribe(() => heard++);
    await store.send("hi");
    expect(store.getSnapshot()).toMatchObject({ status: "ready", error: null });
    expect(store.getSnapshot().messages.map((m) => m.text)).toEqual(["hi", "Done."]);
    expect(report).toHaveBeenCalledTimes(heard);
  });
});
