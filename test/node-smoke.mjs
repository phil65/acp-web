import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AcpClient, createByokTransport, createWebSocketTransport } from "../dist/index.js";
import { startAcpBridge } from "../dist/bridge.js";
import { createStdioTransport } from "../dist/stdio.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

test("Node native: ByokAcpAgent + AcpClient roundtrip", async () => {
  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: { content: "Node native BYOK works!" },
            finish_reason: "stop",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const transport = createByokTransport({
    apiKey: "test",
    model: "test-model",
    fetch: mockFetch,
  });
  const client = new AcpClient(transport);
  try {
    const init = await client.initialize();
    assert.equal(init.info.name, "acp-web-byok");
    const { sessionId } = await client.newSession();
    const res = await client.prompt(sessionId, "hi");
    assert.equal(res.text, "Node native BYOK works!");
    assert.equal(res.stopReason, "end_turn");
    assert.ok(res.messageId);
  } finally {
    client.dispose();
  }
});

test("Node native: startAcpBridge + WebSocket roundtrip", async () => {
  const fixture = resolve(__dirname, "fixtures/mock-stdio-agent.mjs");
  const bridge = await startAcpBridge({
    agentCommand: process.execPath,
    agentArgs: [fixture],
    port: 0,
  });
  try {
    const health = await fetch(`http://${bridge.host}:${bridge.port}/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    if (typeof globalThis.WebSocket === "function") {
      const client = new AcpClient(createWebSocketTransport(bridge.url));
      try {
        const init = await client.initialize();
        assert.equal(init.info.name, "mock-stdio-acp");
        const { sessionId } = await client.newSession();
        const res = await client.prompt(sessionId, "hello bridge");
        assert.equal(res.text, "echo: hello bridge");
      } finally {
        client.dispose();
      }
    }
  } finally {
    await bridge.close();
  }
});

test("Node native: a failed write to an agent (EPIPE) ends its connection, not the bridge", async () => {
  let agentPid;
  const bridge = await startAcpBridge({
    agentCommand: process.execPath,
    agentArgs: [
      "-e",
      `require("node:fs").closeSync(0);
       console.log(JSON.stringify({ jsonrpc: "2.0", method: "ready", params: { pid: process.pid } }));
       setInterval(() => {}, 1000);`,
    ],
    port: 0,
    // The agent exits once the bridge has noticed that it does not read
    onLog: (line) => {
      if (line.startsWith("Could not write to the ACP agent")) process.kill(agentPid);
    },
  });
  try {
    const transport = createWebSocketTransport(bridge.url);
    const closed = new Promise((r) => transport.onClose(r));
    transport.onMessage((message) => {
      agentPid = message.params.pid;
      transport.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    });
    await closed;
    const health = await fetch(`http://${bridge.host}:${bridge.port}/health`);
    assert.equal(health.status, 200);
  } finally {
    await bridge.close();
  }
});

test("Node native: createStdioTransport roundtrip", async () => {
  const fixture = resolve(__dirname, "fixtures/mock-stdio-agent-v2.mjs");
  const transport = createStdioTransport({ command: process.execPath, args: [fixture] });
  const client = new AcpClient(transport);
  try {
    const init = await client.initialize();
    assert.equal(init.info.name, "mock-stdio-acp-v2");
    const { sessionId } = await client.newSession();
    const res = await client.prompt(sessionId, "hello stdio");
    assert.equal(res.text, "v2 echo: hello stdio");
  } finally {
    client.dispose();
  }
  await transport.exited;
});

test("Node native: CLI --help exits cleanly", () => {
  const out = execFileSync(process.execPath, [resolve(rootDir, "dist/cli.js"), "--help"], {
    encoding: "utf8",
  });
  assert.match(out, /acp-web bridge --agent/);
});
