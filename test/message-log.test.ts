import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  MessageLog,
  createMemoryTransportPair,
  redactSecrets,
  type AcpTransport,
  type JsonRpcMessage,
} from "../src/index.js";

const message = (m: object) => ({ jsonrpc: "2.0", ...m }) as JsonRpcMessage;

/** A log with a connection; `receive` hands a message from the agent to the handlers at once. */
function connect(log: MessageLog, send: (m: JsonRpcMessage) => void | Promise<void> = () => {}) {
  const handlers = new Set<(m: JsonRpcMessage) => void>();
  const closers = new Set<(reason?: unknown) => void>();
  const inner: AcpTransport = {
    send,
    onMessage: (h) => (handlers.add(h), () => void handlers.delete(h)),
    onClose: (h) => (closers.add(h), () => void closers.delete(h)),
    close: () => closers.forEach((h) => h("closed")),
  };
  const transport = log.tap(inner);
  transport.onMessage(() => {});
  return {
    transport,
    sent: (m: object) => transport.send(message(m)),
    receive: (m: object) => handlers.forEach((h) => h(message(m))),
    drop: (reason?: unknown) => closers.forEach((h) => h(reason)),
  };
}

const chunk = (text: string, update: object = {}) => ({
  method: "session/update",
  params: {
    sessionId: "s",
    update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text }, ...update },
  },
});
const list = (log: MessageLog) =>
  log.entries.map((e) => [e.method, e.detail, e.messages.length].filter((x) => x !== "").join(" "));

describe("MessageLog", () => {
  test("a request and its answer are one entry, in both directions, though the ids are the same", () => {
    const log = new MessageLog();
    const { sent, receive } = connect(log);
    void sent({ id: 1, method: "session/new", params: {} });
    receive({
      id: 1,
      method: "mcp/message",
      params: { serverId: "x", requestId: "r", method: "tools/call", params: { name: "draw" } },
    });
    expect(log.entries.map((e) => e.open)).toEqual([undefined, true, true]);
    void sent({ id: 1, result: { error: { code: -32000, message: "no canvas" } } });
    expect(log.entries.map((e) => e.open)).toEqual([undefined, true, false]);
    receive({ id: 1, error: { code: -32603, message: "no session" } });
    expect(list(log)).toEqual(["connect 0", "session/new 2", "mcp/message tools/call draw 2"]);
    const [, mine, theirs] = log.entries;
    expect(mine).toMatchObject({ direction: "sent", open: false, error: "no session" });
    expect(theirs).toMatchObject({ direction: "received", open: false, error: "no canvas" });
    expect(mine!.ms).toBeGreaterThanOrEqual(0);
    expect(mine!.messages.map((m) => m.direction)).toEqual(["sent", "received"]);
  });

  test("ids that repeat on the next connection belong to that one", () => {
    const log = new MessageLog();
    const first = connect(log);
    void first.sent({ id: 1, method: "initialize" });
    first.drop("WebSocket closed (code 1006)");
    first.drop("again");
    const second = connect(log);
    void second.sent({ id: 1, method: "initialize" });
    second.receive({ id: 1, result: {} });
    expect(list(log)).toEqual(["connect 0", "initialize 1", "closed 0", "connect 0", "initialize 2"]);
    expect(log.entries[1]).toMatchObject({ open: false });
    expect(log.entries[1]!.ms).toBeUndefined();
    expect(log.entries[2]!.error).toBe("WebSocket closed (code 1006)");
  });

  test("closed by the client is no error", () => {
    const log = new MessageLog();
    connect(log).transport.close();
    expect(list(log)).toEqual(["connect 0", "closed 0"]);
    expect(log.entries[1]!.error).toBeUndefined();
  });

  test("a message that could not be sent says so, and the client still gets the error", async () => {
    const log = new MessageLog();
    const rejects = connect(log, async () => {
      throw new Error("HTTP 502");
    });
    await expect(Promise.resolve(rejects.sent({ id: 1, method: "initialize" }))).rejects.toThrow("HTTP 502");
    expect(log.entries.at(-1)).toMatchObject({ open: false, error: "not sent: HTTP 502" });
    const throws = connect(log, () => {
      throw new Error("closed");
    });
    expect(() => throws.sent({ method: "session/cancel" })).toThrow("closed");
    expect(log.entries.at(-1)).toMatchObject({ method: "session/cancel", error: "not sent: closed" });
    expect(log.entries.at(-1)!.open).toBeUndefined();
  });

  test("chunks of one stream that follow each other are one entry", () => {
    const log = new MessageLog();
    const { receive } = connect(log);
    receive(chunk("a"));
    receive(chunk("b"));
    receive(chunk("other message", { messageId: "m2" }));
    receive({
      method: "session/update",
      params: { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "c", title: "Read a.ts" } },
    });
    receive(chunk("c", { messageId: "m2" }));
    receive({ ...chunk("d"), params: { ...chunk("d", { messageId: "m2" }).params, sessionId: "s2" } });
    expect(list(log).slice(1)).toEqual([
      "session/update agent_message_chunk 2",
      "session/update agent_message_chunk 1",
      "session/update tool_call_update Read a.ts 1",
      "session/update agent_message_chunk 1",
      "session/update agent_message_chunk 1",
    ]);
  });

  test("updates that end a turn or a tool call with an error have it", () => {
    const log = new MessageLog();
    const { receive } = connect(log);
    const update = (u: object) => receive({ method: "session/update", params: { sessionId: "s", update: u } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "failed" });
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: 1, message: "402" } });
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    expect(log.entries.slice(1).map((e) => [e.detail, e.error])).toEqual([
      ["tool_call_update c", "failed"],
      ["state_update idle", "402"],
      ["state_update idle end_turn", undefined],
    ]);
  });

  test("several handlers get a message, which is recorded once; later changes to it don't show", () => {
    const log = new MessageLog();
    const { transport, receive } = connect(log);
    const seen: unknown[] = [];
    const off = transport.onMessage((m) => {
      seen.push(m);
      (m as { params?: unknown }).params = "changed";
    });
    receive({ method: "a", params: 1 });
    expect(seen).toHaveLength(1);
    expect(log.entries).toHaveLength(2);
    expect(JSON.parse(log.entries[1]!.messages[0]!.json).params).toBe(1);
    off();
    receive({ method: "b" });
    expect(log.entries).toHaveLength(3);
  });

  test("a handler that leaves while it gets a message: recorded once, the others go on", () => {
    const log = new MessageLog();
    const inner = new Set<(m: JsonRpcMessage) => void>();
    const transport = log.tap({ send() {}, close() {}, onMessage: (h) => (inner.add(h), () => void inner.delete(h)) });
    const seen: string[] = [];
    const once = transport.onMessage(() => (seen.push("once"), once()));
    const off = transport.onMessage(() => seen.push("stays"));
    for (const method of ["a", "b"]) inner.forEach((h) => h(message({ method })));
    expect(seen).toEqual(["once", "stays", "stays"]);
    expect(list(log)).toEqual(["connect 0", "a 1", "b 1"]);
    off();
    expect(inner.size).toBe(0);
  });

  test("keeps the last messages: a request goes with its answer, a stream loses its first chunks", () => {
    const log = new MessageLog({ maxMessages: 4 });
    const { sent, receive } = connect(log);
    void sent({ id: 1, method: "initialize" });
    receive({ id: 1, result: {} });
    for (const text of ["a", "b", "c"]) receive(chunk(text));
    expect(list(log)).toEqual(["session/update agent_message_chunk 3"]);
    receive(chunk("d"));
    receive(chunk("e"));
    receive({ method: "last" });
    expect(list(log)).toEqual(["session/update agent_message_chunk 3", "last 1"]);
    expect(log.toJsonLines()).not.toContain('"text":"b"');
    expect(log.toJsonLines()).toContain('"text":"c"');
  });

  test("keeps so many characters, and lets go of one message that is too long", () => {
    const log = new MessageLog({ maxChars: 200 });
    const { receive } = connect(log);
    receive({ method: "a", params: "x".repeat(100) });
    receive({ method: "b", params: "x".repeat(100) });
    expect(list(log)).toEqual(["b 1"]);
    receive({ method: "image", params: "x".repeat(500) });
    expect(log.entries).toHaveLength(0);
    receive({ method: "c" });
    expect(list(log)).toEqual(["c 1"]);
  });

  test("clear() empties it; the answer to a request from before names it", () => {
    const log = new MessageLog();
    let changes = 0;
    const off = log.subscribe(() => changes++);
    const { sent, receive } = connect(log);
    void sent({
      id: 7,
      method: "session/prompt",
      params: { prompt: [{ type: "text", text: "Hi" }, { type: "image" }] },
    });
    expect(log.entries.at(-1)!.detail).toBe("Hi [image]");
    log.clear();
    expect(log.entries).toHaveLength(0);
    receive({ id: 7, result: {} });
    expect(list(log)).toEqual(["response session/prompt Hi [image] 1"]);
    expect(changes).toBe(4);
    off();
    receive({ method: "x" });
    expect(changes).toBe(4);
  });

  test("toJsonLines: in the order they came, redacted", () => {
    const log = new MessageLog();
    const { sent, receive } = connect(log);
    void sent({ id: 1, method: "session/new", params: { apiKey: "sk-1" } });
    receive({ method: "between" });
    receive({ id: 1, result: {} });
    const lines = log
      .toJsonLines()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((l) => [l.direction, l.message.method])).toEqual([
      ["sent", "session/new"],
      ["received", "between"],
      ["received", undefined],
    ]);
    expect(lines[0].message.params.apiKey).toBe("[redacted]");
    expect(new Date(lines[0].at).getTime()).toBe(log.entries[1]!.messages[0]!.at);
    expect(log.toJsonLines([log.entries[2]!]).split("\n")).toHaveLength(1);
  });

  test("a v1 agent's own messages: recorded below the translation", async () => {
    const [client, agent] = createMemoryTransportPair();
    agent.onMessage((m) => {
      const { id, method } = m as { id: number; method: string };
      if (method === "initialize")
        void agent.send(
          message({
            id,
            result: { protocolVersion: 1, agentInfo: { name: "old", version: "1" }, agentCapabilities: {} },
          }),
        );
    });
    const log = new MessageLog();
    const acp = new AcpClient(log.tap(client));
    const result = await acp.initialize();
    expect(result.info?.name).toBe("old");
    expect(log.entries.map((e) => e.method)).toEqual(["connect", "initialize"]);
    expect(log.entries[1]!.messages[1]!.json).toContain('"agentInfo"');
    acp.dispose();
    expect(log.entries.at(-1)).toMatchObject({ method: "closed" });
    expect(log.entries.at(-1)!.error).toBeUndefined();
  });
});

test("redactSecrets", () => {
  const input = {
    mcpServers: [
      { type: "http", url: "https://x.example", headers: [{ name: "X-Custom", value: "h1" }] },
      { command: "npx", args: ["--key", "stays"], env: { HOME: "/root", N: 1 } },
      { env: [{ name: "GITHUB_PAT", value: "e1", _meta: { apiKey: "e2" } }, "A=e3"] },
      { headers: [["X-Custom", "h2"], { "X-Other": "h3" }] },
    ],
    apiKey: "k1",
    "x-api-key": "k2",
    accessToken: "k3",
    client_secret: "k4",
    Authorization: ["Bearer k5"],
    option: { name: "OPENAI_API_KEY", value: "k6" },
    hasPassword: true,
    password: null,
    progressToken: "p1",
    usage: { totalTokens: 12, cachedReadTokens: 3 },
    properties: { token: { type: "string", description: "A token" } },
    text: "password: hunter2",
  };
  const R = "[redacted]";
  expect(redactSecrets(input)).toEqual({
    ...input,
    mcpServers: [
      { type: "http", url: "https://x.example", headers: [{ name: "X-Custom", value: R }] },
      { command: "npx", args: ["--key", "stays"], env: { HOME: R, N: R } },
      { env: [{ name: "GITHUB_PAT", value: R, _meta: { apiKey: R } }, R] },
      { headers: [["X-Custom", R], { "X-Other": R }] },
    ],
    apiKey: R,
    "x-api-key": R,
    accessToken: R,
    client_secret: R,
    Authorization: [R],
    option: { name: "OPENAI_API_KEY", value: R },
  });
  expect(input.apiKey).toBe("k1");
});
