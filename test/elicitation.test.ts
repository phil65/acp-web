import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  createMemoryTransportPair,
  type CreateElicitationRequest,
  type JsonRpcMessage,
} from "../src/index.js";

describe("ACP v2 elicitation/create & elicitation/complete", () => {
  test("auto-advertises elicitation capabilities and handles form & url requests", async () => {
    const [clientTransport, agentTransport] = createMemoryTransportPair();
    const receivedInitCaps: unknown[] = [];
    const agentReceivedResponses: JsonRpcMessage[] = [];
    const seenRequests: CreateElicitationRequest[] = [];
    const completedIds: string[] = [];

    agentTransport.onMessage(async (msg) => {
      if ("method" in msg && "id" in msg && msg.method === "initialize") {
        receivedInitCaps.push((msg.params as Record<string, unknown>)?.capabilities);
        await agentTransport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: "test-agent", version: "1.0.0" },
            capabilities: {},
          },
        });
        return;
      }
      if ("id" in msg && !("method" in msg)) {
        agentReceivedResponses.push(msg);
      }
    });

    const client = new AcpClient(clientTransport, {
      onElicitationRequest: async (req) => {
        seenRequests.push(req);
        if (req.mode === "form") {
          return { action: "accept", content: { confirm: true, tag: "v1.0.0" } };
        }
        return { action: "accept" };
      },
    });
    client.onElicitationComplete((n) => completedIds.push(n.elicitationId));

    await client.initialize();
    expect(receivedInitCaps).toEqual([{ elicitation: { form: {}, url: {} } }]);

    await agentTransport.send({
      jsonrpc: "2.0",
      id: 10,
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId: "sess-1",
        message: "Confirm release",
        requestedSchema: {
          type: "object",
          properties: {
            confirm: { type: "boolean" },
            tag: { type: "string" },
          },
          required: ["confirm"],
        },
      },
    });

    await agentTransport.send({
      jsonrpc: "2.0",
      id: 11,
      method: "elicitation/create",
      params: {
        mode: "url",
        sessionId: "sess-1",
        elicitationId: "elicit-42",
        message: "Sign in via browser",
        url: "https://example.com/auth",
      },
    });

    await agentTransport.send({
      jsonrpc: "2.0",
      method: "elicitation/complete",
      params: { elicitationId: "elicit-42" },
    });

    await new Promise((r) => setTimeout(r, 15));

    expect(seenRequests.length).toBe(2);
    expect(agentReceivedResponses).toEqual([
      {
        jsonrpc: "2.0",
        id: 10,
        result: { action: "accept", content: { confirm: true, tag: "v1.0.0" } },
      },
      {
        jsonrpc: "2.0",
        id: 11,
        result: { action: "accept" },
      },
    ]);
    expect(completedIds).toEqual(["elicit-42"]);
    client.dispose();
  });

  test("declines elicitation by default when no handler is provided", async () => {
    const [clientTransport, agentTransport] = createMemoryTransportPair();
    const responses: JsonRpcMessage[] = [];

    agentTransport.onMessage((msg) => {
      if ("id" in msg && !("method" in msg)) responses.push(msg);
    });

    const client = new AcpClient(clientTransport);
    await agentTransport.send({
      jsonrpc: "2.0",
      id: 99,
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId: "sess-1",
        message: "Need input",
        requestedSchema: { type: "object", properties: {} },
      },
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(responses).toEqual([{ jsonrpc: "2.0", id: 99, result: { action: "decline" } }]);
    client.dispose();
  });
});
