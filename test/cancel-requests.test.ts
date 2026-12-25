import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  createMemoryTransportPair,
  type AcpClientOptions,
  type AgentRequestContext,
  type JsonRpcMessage,
} from "../src/index.js";

type Msg = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown };
const tick = () => new Promise((r) => setTimeout(r, 0));

/** An agent that asks `questions` when prompted. It ends its v1 turn once the first is answered. */
async function agent(
  version: 1 | 2,
  questions: { id: string; sessionId?: string; method?: string }[],
  options: AcpClientOptions,
) {
  const [transport, side] = createMemoryTransportPair();
  const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
  const received: string[] = [];
  let promptId: Msg["id"];
  side.onMessage((raw) => {
    const { id, method, result } = raw as Msg;
    if (method === "initialize")
      send({
        id,
        result:
          version === 1
            ? { protocolVersion: 1, agentInfo: { name: "a", version: "1" }, agentCapabilities: {} }
            : { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: { session: {} } },
      });
    else if (method === "session/new") send({ id, result: { sessionId: "s" } });
    else if (method === "session/prompt") {
      promptId = id;
      if (version === 2) send({ id, result: { messageId: "u" } });
      for (const q of questions)
        send({
          id: q.id,
          method: q.method ?? "session/request_permission",
          params: {
            sessionId: q.sessionId ?? "s",
            title: "Run rm",
            toolCall: { toolCallId: "t", title: "Run rm" },
            options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
          },
        });
    } else if (method) received.push(method);
    else {
      received.push(`${id}: ${JSON.stringify(result)}`);
      if (version === 1 && id === questions[0]!.id) send({ id: promptId, result: { stopReason: "cancelled" } });
    }
  });
  const client = new AcpClient(transport, options);
  await client.initialize();
  await client.newSession();
  const turn = client.prompt("s", "clean up");
  turn.catch(() => {});
  await tick();
  return {
    client,
    turn,
    received,
    withdraw: (requestId: string) => send({ method: "$/cancel_request", params: { requestId } }),
  };
}

/** A handler that never answers, like a dialog nobody clicks. */
function dialog() {
  const signals: AbortSignal[] = [];
  const ask = (_params: unknown, { signal }: AgentRequestContext) => {
    signals.push(signal);
    return new Promise<never>(() => {});
  };
  return { ask, aborted: () => signals.map((s) => s.aborted) };
}
const cancelled = JSON.stringify({ outcome: { outcome: "cancelled" } });

describe("an agent's request that is over without an answer", () => {
  test("withdrawn with $/cancel_request: answered, and its handler told", async () => {
    const permission = dialog();
    const elicitation = dialog();
    const { client, received, withdraw } = await agent(
      2,
      [{ id: "p1" }, { id: "p2" }, { id: "e1", method: "elicitation/create" }],
      { onPermissionRequest: permission.ask, onElicitationRequest: elicitation.ask },
    );
    withdraw("p1");
    withdraw("unknown");
    await tick();
    expect(received).toEqual([`p1: ${cancelled}`]);
    expect(permission.aborted()).toEqual([true, false]);
    withdraw("e1");
    await tick();
    expect(received.slice(1)).toEqual([`e1: ${JSON.stringify({ action: "cancel" })}`]);
    expect(elicitation.aborted()).toEqual([true]);
    client.dispose();
    expect(permission.aborted()).toEqual([true, true]);
  });

  test("cancelling a v1 agent's turn answers the permission requests of that session", async () => {
    const { ask, aborted } = dialog();
    const { client, turn, received } = await agent(1, [{ id: "p1" }, { id: "p2", sessionId: "other" }], {
      onPermissionRequest: ask,
    });
    await client.cancel("s");
    expect((await turn).stopReason).toBe("cancelled");
    expect(received).toEqual(["session/cancel", `p1: ${cancelled}`]);
    expect(aborted()).toEqual([true, false]);
    client.dispose();
  });

  test("an answered request stays answered", async () => {
    const { client, received, withdraw } = await agent(1, [{ id: "p1" }], {
      onPermissionRequest: () => ({ outcome: { outcome: "selected", optionId: "yes" } }),
    });
    withdraw("p1");
    await client.cancel("s");
    await tick();
    expect(received).toEqual([
      `p1: ${JSON.stringify({ outcome: { outcome: "selected", optionId: "yes" } })}`,
      "session/cancel",
    ]);
    client.dispose();
  });
});
