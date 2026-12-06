#!/usr/bin/env node
// Minimal stdio ACP v2 mock agent used by bridge integration tests.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextSession = 1;
let nextMsg = 1;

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
        protocolVersion: 2,
        info: { name: "mock-stdio-acp-v2", version: "0.0.2" },
        capabilities: {
          session: {
            prompt: { image: {} },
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
    const promptBlocks = req.params.prompt || [];
    const text = promptBlocks
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join(" ");
    const userMessageId = `v2_user_${nextMsg++}`;
    const thoughtId = `v2_thought_${nextMsg++}`;
    const agentMsgId = `v2_msg_${nextMsg++}`;

    // ACP v2: answer session/prompt immediately with { messageId }
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { messageId: userMessageId },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "user_message",
          messageId: userMessageId,
          content: promptBlocks,
        },
      },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "state_update", state: "running" },
      },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_thought_chunk",
          messageId: thoughtId,
          content: { type: "text", text: "Checking v2 request..." },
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
          messageId: agentMsgId,
          content: { type: "text", text: `v2 echo: ${text}` },
        },
      },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        },
      },
    });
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
