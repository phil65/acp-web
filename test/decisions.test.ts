import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { startAcpBridge, type AcpBridgeOptions } from "../src/bridge.js";
import {
  AcpClient,
  AcpError,
  DECISIONS_CAPABILITY,
  DECISIONS_METHOD,
  DEFAULT_DECISION_MODEL,
  QUOTA_EXCEEDED,
  REQUEST_CANCELLED,
  createByokTransport,
  createWebSocketTransport,
  type DecisionRequest,
  type FetchLike,
} from "../src/index.js";

const ANSWER = {
  id: "gen-dec-1",
  model: "liquid/d1.2",
  provider: "Liquid",
  answers: {
    ruin: { type: "noul", noul: 0.94 },
    style: { type: "choice", choice: "frontier", probabilities: { frontier: 0.9, harbour: 0.1 } },
    wear: { type: "score", score: 1.8 },
  },
  usage: { input_tokens: 100, output_tokens: 0, cost: 0.000002 },
};

const REQUEST = {
  state: "A gold rush town in a desert, abandoned for ten years",
  questions: {
    ruin: { type: "noul", instructions: "Nobody lives here." },
    style: { type: "choice", criteria: { frontier: "wooden false fronts", harbour: "brick at the water" } },
    wear: { type: "score", criteria: ["new", "used", "falling apart"] },
  },
} as const satisfies DecisionRequest;

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** An API that keeps what it was asked. */
function api(respond: (init: RequestInit) => Response | Promise<Response> = () => Response.json(ANSWER)) {
  const seen: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return respond(init!);
  };
  return { seen, fetch };
}

/** An API that never answers; `aborted` resolves once the request was given up. */
function silentApi() {
  const asked = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const { fetch } = api(
    (init) =>
      new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () => {
          aborted.resolve();
          reject(new DOMException("Aborted", "AbortError"));
        });
        asked.resolve();
      }),
  );
  return { fetch, asked: asked.promise, aborted: aborted.promise };
}

const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err as AcpError,
  );

function byok(options: Partial<Parameters<typeof createByokTransport>[0]> = {}) {
  return new AcpClient(createByokTransport({ apiKey: "sk-test", model: "m", discoverModels: false, ...options }));
}

describe("decisions of the BYOK agent", () => {
  test("asks OpenRouter with the user's key, without a session", async () => {
    const { seen, fetch } = api();
    using client = byok({ fetch, headers: { "X-OpenRouter-Title": "Test" } });
    expect(client.supportsDecisions).toBe(false);
    await client.initialize();
    expect(client.supportsDecisions).toBe(true);

    const { answers, usage } = await client.decide({ ...REQUEST, _meta: { mine: 1 } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://openrouter.ai/api/v1/decisions");
    expect(seen[0]!.headers).toMatchObject({ authorization: "Bearer sk-test", "X-OpenRouter-Title": "Test" });
    expect(seen[0]!.body).toEqual({ ...REQUEST, model: DEFAULT_DECISION_MODEL });
    expect(usage?.cost).toBe(0.000002);
    // The types follow the questions
    if (answers.ruin.type === "noul") expect(answers.ruin.noul).toBe(0.94);
    if (answers.style.type === "choice") {
      const style: "frontier" | "harbour" = answers.style.choice;
      expect(style).toBe("frontier");
    }
    if (answers.wear.type === "score") expect(answers.wear.score).toBe(1.8);
    expect.assertions(9);
  });

  test("takes the request's model, then the agent's", async () => {
    const { seen, fetch } = api();
    using client = byok({ fetch, decisionModel: "typesafe/jev-1.14" });
    await client.initialize();
    await client.decide(REQUEST);
    await client.decide({ ...REQUEST, model: "cloudflare/clef-flash" });
    expect(seen.map((s) => s.body.model)).toEqual(["typesafe/jev-1.14", "cloudflare/clef-flash"]);
  });

  test("is offered for OpenRouter only, and for a proxy of it when told so", async () => {
    const { seen, fetch } = api();
    using other = byok({ fetch, baseUrl: "https://api.openai.com/v1" });
    await other.initialize();
    expect(other.supportsDecisions).toBe(false);
    expect((await errorOf(other.decide(REQUEST))).code).toBe(-32601);
    expect((await errorOf(other.request(DECISIONS_METHOD, REQUEST))).code).toBe(-32601);
    expect(seen).toHaveLength(0);

    using proxy = byok({ fetch, baseUrl: "https://app.example.com/ai", decisions: true });
    await proxy.initialize();
    await proxy.decide(REQUEST);
    expect(seen[0]!.url).toBe("https://app.example.com/ai/decisions");
  });

  test("errors keep their code", async () => {
    const answers = [
      Response.json({ error: { code: 400, message: "box is not served" } }, { status: 400 }),
      Response.json(
        { error: { code: 402, message: "Insufficient credits", metadata: { limit_source: "credits" } } },
        { status: 402 },
      ),
      Response.json({ error: { message: "no answers" } }),
    ];
    const { seen, fetch } = api(() => answers.shift()!);
    using client = byok({ fetch });
    await client.initialize();
    const refused = await errorOf(client.decide(REQUEST));
    expect(refused).toBeInstanceOf(AcpError);
    expect(refused.code).toBe(-32400);
    expect(refused.message).toContain("box is not served");
    expect((await errorOf(client.decide(REQUEST))).code).toBe(QUOTA_EXCEEDED);
    expect((await errorOf(client.decide(REQUEST))).code).toBe(-32603);
    expect((await errorOf(client.decide({ state: "x", questions: {} }))).code).toBe(-32602);
    expect(seen).toHaveLength(3);

    using keyless = byok({ fetch, apiKey: "" });
    await keyless.initialize();
    expect((await errorOf(keyless.decide(REQUEST))).code).toBe(-32000);
  });

  test("an aborted signal ends the model request, and so does closing the client", async () => {
    const first = silentApi();
    using client = byok({ fetch: first.fetch });
    await client.initialize();
    const controller = new AbortController();
    const decision = errorOf(client.decide(REQUEST, { signal: controller.signal }));
    await first.asked;
    controller.abort();
    expect((await decision).code).toBe(REQUEST_CANCELLED);
    await first.aborted;
    expect((await errorOf(client.decide(REQUEST, { signal: controller.signal }))).code).toBe(REQUEST_CANCELLED);

    const second = silentApi();
    const closing = byok({ fetch: second.fetch });
    await closing.initialize();
    const dropped = errorOf(closing.decide(REQUEST));
    await second.asked;
    closing.dispose();
    expect((await dropped).code).toBe(-32000);
    await second.aborted;
  });
});

describe("decisions of the bridge", () => {
  const bridgeTo = (fixture: string, decisions?: AcpBridgeOptions["decisions"]) =>
    startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: [resolve(import.meta.dir, "fixtures", fixture)],
      port: 0,
      decisions,
    });

  test.each(["mock-stdio-agent.mjs", "mock-stdio-agent-v2.mjs"])("answers for %s", async (fixture) => {
    const { seen, fetch } = api();
    const bridge = await bridgeTo(fixture, { apiKey: "sk-bridge", fetch });
    try {
      using client = new AcpClient(createWebSocketTransport(bridge.url));
      await client.initialize();
      expect(client.supportsDecisions).toBe(true);
      const { answers } = await client.decide(REQUEST);
      expect(answers.style).toMatchObject({ choice: "frontier" });
      expect(seen[0]!.headers.authorization).toBe("Bearer sk-bridge");
      expect(seen[0]!.body.model).toBe(DEFAULT_DECISION_MODEL);
      expect((await errorOf(client.decide({ questions: {} }))).code).toBe(-32602);
      // The agent itself goes on as before, also when it is asked to initialize again
      const { sessionId } = await client.newSession();
      expect((await client.prompt(sessionId, "hi")).text).toContain("hi");
      await client.initialize();
      expect(client.supportsDecisions).toBe(true);
    } finally {
      await bridge.close();
    }
  });

  test("offers nothing unless told to", async () => {
    const bridge = await bridgeTo("mock-stdio-agent-v2.mjs");
    try {
      using client = new AcpClient(createWebSocketTransport(bridge.url));
      await client.initialize();
      expect(client.supportsDecisions).toBe(false);
    } finally {
      await bridge.close();
    }
  });

  test("an agent that decides itself is left to it", async () => {
    const { seen, fetch } = api();
    const agent = `
      const { createInterface } = require("node:readline");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        const result = method === "initialize"
          ? { protocolVersion: 2, info: { name: "own", version: "1" }, capabilities: { _meta: { "${DECISIONS_CAPABILITY}": {} } } }
          : { model: "own", answers: { q: { type: "noul", noul: 1 } } };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });`;
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: ["-e", agent],
      port: 0,
      decisions: { apiKey: "sk-bridge", fetch },
    });
    try {
      using client = new AcpClient(createWebSocketTransport(bridge.url));
      await client.initialize();
      expect((await client.decide({ state: "x", questions: { q: { type: "noul" } } })).model).toBe("own");
      expect(seen).toHaveLength(0);
    } finally {
      await bridge.close();
    }
  });

  test("withdrawing or leaving ends the model request", async () => {
    const withdrawn = silentApi();
    const left = silentApi();
    const apis = [withdrawn, left];
    const bridge = await bridgeTo("mock-stdio-agent.mjs", {
      apiKey: "sk-bridge",
      fetch: (url, init) => apis.shift()!.fetch(url, init),
    });
    try {
      const client = new AcpClient(createWebSocketTransport(bridge.url));
      await client.initialize();
      const controller = new AbortController();
      const decision = errorOf(client.decide(REQUEST, { signal: controller.signal }));
      await withdrawn.asked;
      controller.abort();
      expect((await decision).code).toBe(REQUEST_CANCELLED);
      await withdrawn.aborted;

      const open = errorOf(client.decide(REQUEST));
      await left.asked;
      client.dispose();
      expect((await open).code).toBe(-32000);
      await left.aborted;
    } finally {
      await bridge.close();
    }
  });
});
