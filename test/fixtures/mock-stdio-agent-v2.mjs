#!/usr/bin/env node
// Minimal stdio ACP v2 mock agent used by bridge integration tests.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextSession = 1;
let nextMsg = 1;

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

// Prompt delivery (RFD #1261). A prompt whose text starts with "slow" runs a two-step turn
// with a safe point (150 ms pause) between the steps where waiting steers go in; any other
// prompt finishes at once.
const sessions = new Map();

function getSession(sid) {
  let session = sessions.get(sid);
  if (!session) {
    session = { busy: false, cancelled: false, steers: [], queued: [] };
    sessions.set(sid, session);
  }
  return session;
}

function textOf(blocks) {
  return blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join(" ");
}

function update(sid, u) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: u } });
}

// Inserts a user message: response first for prompts that start a turn; for steers the
// user_message comes first, followed by agent output before the response (both are allowed).
function insert(sid, entry, steered) {
  const messageId = `v2_user_${nextMsg++}`;
  if (steered) {
    update(sid, { sessionUpdate: "user_message", messageId, content: entry.blocks });
    update(sid, {
      sessionUpdate: "agent_message_chunk",
      messageId: `v2_msg_${nextMsg++}`,
      content: { type: "text", text: `[steered: ${textOf(entry.blocks)}] ` },
    });
    send({ jsonrpc: "2.0", id: entry.id, result: { messageId } });
  } else {
    send({ jsonrpc: "2.0", id: entry.id, result: { messageId } });
    update(sid, { sessionUpdate: "user_message", messageId, content: entry.blocks });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTurn(sid, session, entries) {
  session.busy = true;
  session.cancelled = false;
  for (const entry of entries) insert(sid, entry, false);
  const text = entries.map((e) => textOf(e.blocks)).join(" + ");
  update(sid, { sessionUpdate: "state_update", state: "running" });
  update(sid, {
    sessionUpdate: "agent_thought_chunk",
    messageId: `v2_thought_${nextMsg++}`,
    content: { type: "text", text: "Checking v2 request..." },
  });
  let stopReason = "end_turn";
  if (text.startsWith("slow")) {
    update(sid, {
      sessionUpdate: "agent_message_chunk",
      messageId: `v2_msg_${nextMsg++}`,
      content: { type: "text", text: `step 1 of ${text}. ` },
    });
    await sleep(150);
    if (session.cancelled) {
      stopReason = "cancelled";
    } else {
      for (const steer of session.steers.splice(0)) insert(sid, steer, true);
      update(sid, {
        sessionUpdate: "agent_message_chunk",
        messageId: `v2_msg_${nextMsg++}`,
        content: { type: "text", text: "step 2." },
      });
    }
  } else {
    update(sid, {
      sessionUpdate: "agent_message_chunk",
      messageId: `v2_msg_${nextMsg++}`,
      content: { type: "text", text: `v2 echo: ${text}` },
    });
  }
  update(sid, {
    sessionUpdate: "state_update",
    state: "idle",
    stopReason,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  });
  session.busy = false;
  // Waiting steers start the next turn together, then each queued prompt gets its own turn.
  const next = session.steers.length > 0 ? session.steers.splice(0) : session.queued.splice(0, 1);
  if (next.length > 0) void runTurn(sid, session, next);
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);

  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 2,
        info: { name: "mock-stdio-acp-v2", version: "0.0.2" },
        capabilities: {
          session: {
            prompt: { image: {}, delivery: { steer: {}, queue: {} } },
            mcp: { stdio: {}, acp: {} },
            systemPrompt: {},
          },
        },
      },
    });
    return;
  }

  if (req.method === "test/env") {
    send({ jsonrpc: "2.0", id: req.id, result: { value: process.env[req.params?.name] ?? null } });
    return;
  }

  if (req.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: `stdio_v2_sess_${nextSession++}`,
        configOptions: [
          {
            configId: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "mock-v2",
            options: [{ value: "mock-v2", name: "Mock v2" }],
          },
        ],
        _meta: {
          receivedMcpServers: req.params?.mcpServers ?? [],
          receivedSystemPrompt: req.params?.systemPrompt ?? null,
          receivedMeta: req.params?._meta ?? null,
        },
      },
    });
    return;
  }

  if (req.method === "session/resume") {
    const sid = req.params?.sessionId ?? "";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "state_update", state: "idle" },
      },
    });
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        configOptions: [],
        _meta: {
          receivedMcpServers: req.params?.mcpServers ?? [],
          receivedSystemPrompt: req.params?.systemPrompt ?? null,
        },
      },
    });
    return;
  }

  if (req.method === "session/prompt") {
    const sid = req.params.sessionId;
    const delivery = req.params.delivery ?? null;
    if (delivery !== null && delivery !== "steer" && delivery !== "queue") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32602, message: `Unsupported delivery ${JSON.stringify(delivery)}` },
      });
      return;
    }
    const session = getSession(sid);
    const entry = { id: req.id, blocks: req.params.prompt || [] };
    if (!session.busy) {
      void runTurn(sid, session, [entry]);
    } else if (delivery === "queue") {
      session.queued.push(entry);
    } else {
      // `steer`, and (this mock's own choice) a prompt without delivery while busy.
      session.steers.push(entry);
    }
    return;
  }

  if (req.method === "$/cancel_request") {
    for (const session of sessions.values()) {
      for (const list of [session.steers, session.queued]) {
        const idx = list.findIndex((e) => e.id === req.params?.requestId);
        if (idx < 0) continue;
        const [entry] = list.splice(idx, 1);
        send({
          jsonrpc: "2.0",
          id: entry.id,
          error: { code: -32800, message: "Request cancelled" },
        });
        return;
      }
    }
    return;
  }

  if (req.method === "session/cancel") {
    const session = sessions.get(req.params?.sessionId);
    if (session?.busy) session.cancelled = true;
    return;
  }

  if (req.method === "session/close") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }

  if (req.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Unknown method ${req.method}` },
    });
  }
});
