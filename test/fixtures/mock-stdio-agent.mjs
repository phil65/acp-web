#!/usr/bin/env node
// Minimal stdio ACP mock agent used by bridge integration tests.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextSession = 1;

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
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
        protocolVersion: 1,
        agentInfo: { name: "mock-stdio-acp", version: "0.0.1" },
      },
    });
    return;
  }

  if (req.method === "test/env") {
    send({ jsonrpc: "2.0", id: req.id, result: { value: process.env[req.params?.name] ?? null } });
    return;
  }

  if (req.method === "session/load") {
    send({ jsonrpc: "2.0", id: req.id, result: { receivedMcpServers: req.params?.mcpServers ?? [] } });
    return;
  }

  if (req.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: `stdio_sess_${nextSession++}`,
        _meta: {
          receivedMcpServers: req.params?.mcpServers ?? [],
        },
      },
    });
    return;
  }

  if (req.method === "session/prompt") {
    const sid = req.params.sessionId;
    const text = (req.params.prompt || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join(" ");

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking request..." },
        },
      },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `echo: ${text}` },
        },
      },
    });

    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { stopReason: "end_turn" },
    });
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
