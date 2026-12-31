import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { startAcpBridge, type AcpBridgeOptions } from "../src/bridge.js";
import {
  AcpClient,
  AcpError,
  ByokAcpAgent,
  DECISIONS_CAPABILITY,
  DECISIONS_METHOD,
  DEFAULT_DECISION_MODEL,
  QUOTA_EXCEEDED,
  REQUEST_CANCELLED,
  createByokTransport,
  createMemoryTransportPair,
  createOpenRouterDecisionProvider,
  createWebSocketTransport,
  type DecisionProvider,
  type DecisionRequest,
  type FetchLike,
  type JsonRpcMessage,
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
    expect.assertions(10);
  });

  test("takes the request's model, then the agent's", async () => {
    const { seen, fetch } = api();
    using client = byok({ fetch, decisionModel: "typesafe/jev-1.14" });
    await client.initialize();
    await client.decide(REQUEST);
    await client.decide({ ...REQUEST, model: "cloudflare/clef-flash" });
    expect(seen.map((s) => s.body.model)).toEqual(["typesafe/jev-1.14", "cloudflare/clef-flash"]);
  });

  test("passes on everything the API takes and answers, typed", async () => {
    const answers = {
      total: { type: "extract_number", value: 1080, span: [20, 25], p_null: 0.01 },
      due: { type: "extract_date", value: "2026-10-02" },
      people: { type: "multi_extract_text", value: ["Dana", "Priya"], spans: [[0, 4], null] },
      paid: { type: "extract_estimate", value: 12, p10: 3, p90: 30 },
      next: { type: "extract_forecast", value: [1, 2], steps: [{ value: 1 }, { value: 2 }] },
      stamp: { type: "box", box: { top: 0.1, bottom: 0.2, left: 0.3, right: 0.4 } },
      kinds: { type: "multi_choice", choices: ["bill"] },
      odd: { type: "refusal" },
    };
    const { seen, fetch } = api(() => Response.json({ model: "m", answers, truncated: false, state_text: "…" }));
    using client = byok({ fetch });
    await client.initialize();
    const request = {
      model: "liquid/d1.2",
      state: "Invoice scan",
      questions: {
        total: { type: "extract_number", instructions: "The total", criteria: { unit: "USD", decimals: 2 } },
        due: { type: "extract_date", instructions: "Due", criteria: { null_threshold: 0.3 } },
        people: { type: "multi_extract_text", instructions: "Contacts" },
        paid: { type: "extract_estimate", instructions: "Days until it is paid", criteria: { min: 0, max: 90 } },
        next: { type: "extract_forecast", criteria: { min: 0, max: 9, horizon: 2, interval: "month" } },
        stamp: { type: "box", instructions: "The stamp in scan" },
        kinds: { type: "multi_choice", criteria: { bill: "a bill", spam: null } },
        odd: { type: "predicate", instructions: "It is odd", criteria: { true: "odd", false: "even" } },
      },
      assets: { scan: { type: "image", format: "png", data_base64: "AAAA" } },
      reference_date: "2026-09-02",
      provider: { order: ["Liquid"] },
      user: "u1",
    } as const satisfies DecisionRequest;
    const response = await client.decide(request);
    expect(seen[0]!.body).toEqual(request);
    expect(response.answers as unknown).toEqual(answers);
    expect(response.state_text).toBe("…");
    const { total, people, next, kinds } = response.answers;
    const sum: number | null = total.type === "extract_number" ? total.value : null;
    const names: string[] | null = people.type === "multi_extract_text" ? people.value : null;
    const steps = next.type === "extract_forecast" ? next.steps : undefined;
    const kind: "bill" | "spam" | undefined = kinds.type === "multi_choice" ? kinds.choices[0] : undefined;
    expect([sum, names?.length, steps?.length, kind]).toEqual([1080, 2, 2, "bill"]);
  });

  test("lists the models with the kinds of questions they answer", async () => {
    const [judgments, values] = ["/api/v1/decisions", "/api/alpha/extractions"] as const;
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(String(url));
      const both = { id: "liquid/d1.2", endpoints: [judgments, values], architecture: { input_modalities: ["image"] } };
      return Response.json({
        data: String(url).includes("output_modalities")
          ? [{ id: "typesafe/jev-1.14", endpoints: [judgments] }, both]
          : [both, { id: "scaledown/extract", endpoints: ["/api/v1/chat/completions", values] }],
      });
    };
    using client = byok({ fetch });
    expect((await errorOf(client.decisionModels())).code).toBe(-32601);
    await client.initialize();
    const models = await client.decisionModels();
    expect(models.map((m) => [m.id, m.answers])).toEqual([
      ["typesafe/jev-1.14", ["judgments"]],
      ["liquid/d1.2", ["judgments", "values"]],
      ["scaledown/extract", ["values"]],
    ]);
    expect(models[1]!.inputModalities).toEqual(["image"]);
    expect(urls.sort()).toEqual([
      "https://openrouter.ai/api/v1/models?endpoints=/api/alpha/extractions",
      "https://openrouter.ai/api/v1/models?output_modalities=decisions",
    ]);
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
      Response.json(
        { error: { code: 400, message: "box is not served", metadata: { accepted_question_types: ["noul"] } } },
        { status: 400 },
      ),
      Response.json(
        { error: { code: 402, message: "Insufficient credits", metadata: { limit_source: "openrouter_credits" } } },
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
    expect(refused.data).toEqual({ accepted_question_types: ["noul"] });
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

test("a late answer goes to no other client of the agent", async () => {
  const slow = silentApi();
  const agent = new ByokAcpAgent({ apiKey: "sk-test", model: "m", discoverModels: false, fetch: slow.fetch });
  const [page1, side1] = createMemoryTransportPair();
  agent.attach(side1);
  const first = new AcpClient(page1);
  await first.initialize();
  void first.decide(REQUEST).catch(() => {});
  await slow.asked;

  const [page2, side2] = createMemoryTransportPair();
  const got: JsonRpcMessage[] = [];
  page2.onMessage((msg) => void got.push(msg));
  agent.attach(side2);
  await slow.aborted;
  await Bun.sleep(5);
  expect(got).toEqual([]);
  first.dispose();
});

test("the caller's headers replace the agent's, whatever their case", async () => {
  const { seen, fetch } = api();
  using client = byok({ fetch, headers: { Authorization: "Bearer proxy" } });
  await client.initialize();
  await client.decide(REQUEST);
  expect(new Headers(seen[0]!.headers).get("authorization")).toBe("Bearer proxy");
});

test("aborting after the answer withdraws nothing", async () => {
  const sent: string[] = [];
  let receive: (msg: JsonRpcMessage) => void = () => {};
  using client = new AcpClient({
    // Answers before `send` returns
    send(msg) {
      const { id, method } = msg as { id?: number; method: string };
      sent.push(method);
      if (id === undefined) return;
      const capabilities = { _meta: { [DECISIONS_CAPABILITY]: {} } };
      const init = { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities };
      receive({ jsonrpc: "2.0", id, result: method === "initialize" ? init : ANSWER });
    },
    onMessage(handler) {
      receive = handler;
      return () => {};
    },
    close() {},
  });
  await client.initialize();
  const controller = new AbortController();
  await client.decide(REQUEST, { signal: controller.signal });
  controller.abort();
  await Bun.sleep(1);
  expect(sent).toEqual(["initialize", DECISIONS_METHOD]);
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
      // The agent itself goes on as before
      const { sessionId } = await client.newSession();
      expect((await client.prompt(sessionId, "hi")).text).toContain("hi");
    } finally {
      await bridge.close();
    }
  });

  test.each(["mock-stdio-agent.mjs", "mock-stdio-agent-v2.mjs"])(
    "still offers them when a client of %s initializes again",
    async (fixture) => {
      const bridge = await bridgeTo(fixture, { apiKey: "sk-bridge", fetch: api().fetch });
      try {
        using client = new AcpClient(createWebSocketTransport(bridge.url));
        await client.initialize();
        await client.initialize();
        expect(client.supportsDecisions).toBe(true);
        expect((await client.decide(REQUEST)).model).toBe("liquid/d1.2");
      } finally {
        await bridge.close();
      }
    },
  );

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

describe("decisions of the command", () => {
  /** What `acp-web bridge` says once it listens, or before it gives up. */
  async function start(args: string[], key?: string): Promise<string> {
    const { OPENROUTER_API_KEY: _, ...env } = process.env;
    const cli = resolve(import.meta.dir, "../src/cli.ts");
    const child = Bun.spawn([process.execPath, cli, "bridge", "--agent", "none", "--port", "0", ...args], {
      env: key ? { ...env, OPENROUTER_API_KEY: key } : env,
      stderr: "pipe",
    });
    let said = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) {
      said += decoder.decode(chunk, { stream: true });
      if (said.includes("Allowed origins")) break;
    }
    child.kill();
    await child.exited;
    return said;
  }

  test("are on with a key in the environment, unless told not to", async () => {
    const [on, off, keyless, impossible] = await Promise.all([
      start(["--decision-model", "liquid/d1.2"], "sk-test"),
      start(["--no-decisions"], "sk-test"),
      start([]),
      start(["--decision-model", "liquid/d1.2"]),
    ]);
    expect(on).toContain("Answering decisions with OPENROUTER_API_KEY (liquid/d1.2)");
    expect(on).not.toContain("sk-test");
    expect(off).toContain("Listening");
    expect(off).not.toContain("decisions");
    expect(keyless).toContain("Listening");
    expect(keyless).not.toContain("decisions");
    expect(impossible).toContain("needs OPENROUTER_API_KEY");
  });
});

describe("mix-and-match DecisionProvider", () => {
  test("AcpClient routes to its own DecisionProvider independently of the agent transport", async () => {
    const { seen, fetch } = api();
    let disposed = false;
    const custom: DecisionProvider = {
      async decide(request) {
        return {
          model: request.model ?? "custom-local",
          answers: Object.fromEntries(
            Object.keys(request.questions).map((k) => [k, { type: "noul", noul: 0.77 }]),
          ) as never,
        };
      },
      async models() {
        return [{ id: "custom-local", name: "Custom Local", answers: ["judgments"] }];
      },
      dispose() {
        disposed = true;
      },
    };

    // Even when the BYOK agent itself offers OpenRouter decisions, the client's explicit choice wins.
    using client = new AcpClient(createByokTransport({ apiKey: "sk-test", model: "m", discoverModels: false, fetch }), {
      decisions: custom,
    });
    await client.initialize();
    expect(client.supportsDecisions).toBe(true);
    const res = await client.decide({ state: "hi", questions: { ok: { type: "noul", instructions: "ok?" } } });
    expect(res.model).toBe("custom-local");
    expect(seen).toHaveLength(0);
    expect((await client.decisionModels()).map((m) => m.id)).toEqual(["custom-local"]);

    // Switching to OpenRouter DecisionProvider or back to the agent works without reconnecting
    client.setDecisions(createOpenRouterDecisionProvider({ apiKey: "sk-or", fetch }));
    await client.decide(REQUEST);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.authorization).toBe("Bearer sk-or");

    client.setDecisions(null);
    await client.decide(REQUEST);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.headers.authorization).toBe("Bearer sk-test");

    client.dispose();
    expect(disposed).toBe(false);
  });

  test("cancelling a provider that ignores signal still fails with REQUEST_CANCELLED, and dispose cancels decisionModels", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let modelsAborted = false;
    const stubborn: DecisionProvider = {
      async decide() {
        started.resolve();
        await finish.promise;
        return { model: "stubborn", answers: { q: { type: "noul", noul: 1 } } as never };
      },
      async models({ signal } = {}) {
        return await new Promise((_, reject) => {
          signal?.addEventListener("abort", () => {
            modelsAborted = true;
            reject(new Error("aborted"));
          });
        });
      },
    };

    // Over BYOK ACP: $/cancel_request aborts the signal; even when the provider resolves anyway, it must not succeed
    using byokClient = new AcpClient(
      createByokTransport({ apiKey: "k", model: "m", discoverModels: false, decisions: stubborn }),
    );
    await byokClient.initialize();
    const ac = new AbortController();
    const pending = errorOf(
      byokClient.decide({ state: "x", questions: { q: { type: "noul" } } }, { signal: ac.signal }),
    );
    await started.promise;
    ac.abort();
    finish.resolve();
    expect((await pending).code).toBe(REQUEST_CANCELLED);

    // On AcpClient directly: dispose() cancels an in-flight provider decisionModels() call
    const direct = new AcpClient(createByokTransport({ apiKey: "k", model: "m", discoverModels: false }), {
      decisions: stubborn,
    });
    const modelsPromise = errorOf(direct.decisionModels());
    direct.dispose();
    expect((await modelsPromise).code).toBe(-32000);
    expect(modelsAborted).toBe(true);
  });

  test("ByokAcpAgent and bridge can serve a custom DecisionProvider over ACP", async () => {
    const custom: DecisionProvider = {
      async decide(request) {
        return {
          model: request.model ?? "local-d1",
          answers: { q: { type: "noul", noul: 0.91 } } as never,
        };
      },
    };

    // Non-OpenRouter BYOK agent advertising a custom DecisionProvider (without models())
    using byokClient = new AcpClient(
      createByokTransport({
        provider: "anthropic",
        apiKey: "sk-ant",
        model: "claude-sonnet-5-6",
        discoverModels: false,
        decisions: custom,
      }),
    );
    await byokClient.initialize();
    expect(byokClient.supportsDecisions).toBe(true);
    expect((await byokClient.decide({ state: "x", questions: { q: { type: "noul" } } })).model).toBe("local-d1");
    expect((await errorOf(byokClient.decisionModels())).code).toBe(-32601);

    // Bridge with a custom DecisionProvider
    const bridge = await startAcpBridge({
      agentCommand: process.execPath,
      agentArgs: [resolve(import.meta.dir, "fixtures", "mock-stdio-agent-v2.mjs")],
      port: 0,
      decisions: custom,
    });
    try {
      using wsClient = new AcpClient(createWebSocketTransport(bridge.url));
      await wsClient.initialize();
      expect(wsClient.supportsDecisions).toBe(true);
      expect((await wsClient.decide({ state: "x", questions: { q: { type: "noul" } } })).model).toBe("local-d1");
      expect((await errorOf(wsClient.decisionModels())).code).toBe(-32601);
    } finally {
      await bridge.close();
    }
  });
});
