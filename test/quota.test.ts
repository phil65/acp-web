import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  AcpError,
  AcpSessionStore,
  ByokAcpAgent,
  createByokTransport,
  createMemoryTransportPair,
  fetchOpenRouterQuota,
  isOpenRouterUrl,
  openRouterQuotaError,
  parseOpenRouterQuota,
  quotaPoolUrl,
  QUOTA_EXCEEDED,
  type AcpTransport,
  type FetchLike,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type QuotaPool,
  type QuotaStatusResponse,
} from "../src/index.js";

// -----------------------------------------------------------------------------
// OpenRouter payloads (shapes from https://openrouter.ai/docs/api/reference/limits, 2026-12-10)
// -----------------------------------------------------------------------------

const NOW = Date.parse("2026-11-20T15:30:00Z");

/** The docs' example: a key with a weekly $500 limit, its `key_limit` budget, free-model counter. */
const KEY_WITH_LIMIT = {
  data: {
    label: "sk-or-v1-abc...6ed",
    is_management_key: false,
    is_provisioning_key: false,
    limit: 500,
    limit_reset: "weekly",
    limit_remaining: 406.54343450199997,
    include_byok_in_limit: false,
    budgets: [
      {
        scope: "key_limit",
        guardrail_id: null,
        budget_id: null,
        limit_usd: 500,
        spend_usd: 93.456565498,
        remaining_usd: 406.54343450199997,
        reset_interval: "weekly",
        resets_at: "2026-11-23T00:00:00.000Z",
        include_byok: false,
      },
    ],
    effective_budget: null,
    usage: 420.006262049,
    usage_daily: 93.456565498,
    usage_weekly: 93.456565498,
    usage_monthly: 420.006262049,
    byok_usage: 0,
    byok_usage_daily: 0,
    byok_usage_weekly: 0,
    byok_usage_monthly: 0,
    is_free_tier: false,
    expires_at: null,
    free_model_daily_requests: { used: 1004, limit: 1000, remaining: 0 },
    rate_limit: { requests: -1, interval: "10s", note: "This field is deprecated and safe to ignore." },
  },
};

/** A key without a limit and without budgets (the common BYOK case). */
const KEY_UNLIMITED = {
  data: {
    label: "sk-or-v1-def...123",
    limit: null,
    limit_reset: null,
    limit_remaining: null,
    include_byok_in_limit: false,
    budgets: [],
    effective_budget: null,
    usage: 34.658437883,
    usage_daily: 0.074350125,
    usage_weekly: 2.97171767,
    usage_monthly: 10.453525095,
    is_free_tier: false,
    free_model_daily_requests: { used: 0, limit: 1000, remaining: 1000 },
  },
};

/** The docs' budget excerpt: two guardrail budgets, the member one nearly spent. */
const KEY_WITH_BUDGETS = {
  data: {
    limit: null,
    limit_remaining: null,
    budgets: [
      {
        scope: "workspace_default_member",
        guardrail_id: "0df9e665-d932-5740-b2c7-b52af166bc11",
        budget_id: null,
        limit_usd: 100,
        spend_usd: 40,
        remaining_usd: 60,
        reset_interval: "weekly",
        resets_at: "2026-10-12T00:00:00.000Z",
        include_byok: false,
      },
      {
        scope: "member",
        guardrail_id: "6b1d2c3e-4f50-4a61-9b72-83c4d5e6f708",
        budget_id: null,
        limit_usd: 50,
        spend_usd: 52,
        remaining_usd: -2,
        reset_interval: "weekly",
        resets_at: "2026-10-12T00:00:00.000Z",
        include_byok: false,
      },
      {
        scope: "workspace",
        guardrail_id: null,
        budget_id: "wb_1",
        limit_usd: 1000,
        spend_usd: 10,
        remaining_usd: 990,
        reset_interval: null,
        resets_at: null,
        include_byok: false,
      },
    ],
  },
};

const CREDITS = { data: { total_credits: 45, total_usage: 34.658437883 } };

describe("parseOpenRouterQuota", () => {
  test("credits, the key's weekly limit and the free-model counter", () => {
    expect(parseOpenRouterQuota(KEY_WITH_LIMIT, CREDITS, NOW)).toEqual([
      {
        poolId: "credits",
        label: "Credits",
        state: "available",
        url: "https://openrouter.ai/settings/credits",
        meters: [
          {
            meterId: "balance",
            label: "Balance",
            usedPercent: 77.02,
            used: 34.658437883,
            limit: 45,
            remaining: 10.341562117,
            unit: "USD",
          },
        ],
      },
      {
        poolId: "key_limit",
        label: "API key limit",
        state: "available",
        url: "https://openrouter.ai/settings/keys",
        meters: [
          {
            meterId: "weekly",
            label: "Weekly limit",
            usedPercent: 18.69,
            used: 93.456565498,
            limit: 500,
            remaining: 406.543434502,
            unit: "USD",
            window: "P7D",
            resetsAt: "2026-11-23T00:00:00.000Z",
          },
        ],
      },
      {
        poolId: "free_models",
        label: "Free model requests",
        description: "Requests to :free models",
        state: "exhausted",
        meters: [
          {
            meterId: "daily",
            label: "Daily requests",
            usedPercent: 100.4,
            used: 1004,
            limit: 1000,
            remaining: 0,
            unit: "requests",
            window: "P1D",
            resetsAt: "2026-11-21T00:00:00.000Z",
            status: "exceeded",
          },
        ],
      },
    ]);
  });

  test("a key without limit or budgets: only what OpenRouter reports, nothing made up", () => {
    const pools = parseOpenRouterQuota(KEY_UNLIMITED, undefined, NOW);
    expect(pools.map((p) => p.poolId)).toEqual(["free_models"]);
    expect(pools[0]!.state).toBe("available");
    // No `usage_*` pool: all-time / daily usage without a limit is no quota.
    expect(JSON.stringify(pools)).not.toContain("34.65");
  });

  test("budgets: one pool per scope in enforcement order, exhausted at or below zero", () => {
    const pools = parseOpenRouterQuota(KEY_WITH_BUDGETS, undefined, NOW);
    expect(pools.map((p) => [p.poolId, p.label, p.state])).toEqual([
      ["workspace_default_member", "Workspace member budget", "available"],
      ["member", "Member budget", "exhausted"],
      ["workspace", "Workspace budget", "available"],
    ]);
    expect(pools[1]!.meters).toEqual([
      {
        meterId: "weekly",
        label: "Weekly limit",
        usedPercent: 104,
        used: 52,
        limit: 50,
        remaining: -2,
        unit: "USD",
        window: "P7D",
        resetsAt: "2026-10-12T00:00:00.000Z",
        status: "exceeded",
      },
    ]);
    // A lifetime budget: no window, no reset.
    expect(pools[2]!.meters).toEqual([
      { meterId: "total", label: "Limit", usedPercent: 1, used: 10, limit: 1000, remaining: 990, unit: "USD" },
    ]);
  });

  test("a key limit without a key_limit budget comes from limit / limit_remaining / limit_reset", () => {
    const pools = parseOpenRouterQuota({ data: { limit: 20, limit_remaining: 0, limit_reset: "monthly" } });
    expect(pools).toEqual([
      {
        poolId: "key_limit",
        label: "API key limit",
        state: "exhausted",
        url: "https://openrouter.ai/settings/keys",
        meters: [
          {
            meterId: "monthly",
            label: "Monthly limit",
            limit: 20,
            remaining: 0,
            unit: "USD",
            window: "P1M",
            status: "exceeded",
          },
        ],
      },
    ]);
  });

  test("tolerates garbage and a negative balance", () => {
    expect(parseOpenRouterQuota(null)).toEqual([]);
    expect(parseOpenRouterQuota("nope", 42)).toEqual([]);
    expect(parseOpenRouterQuota({ data: { budgets: [null, 3, { scope: 7 }] } })).toEqual([
      {
        poolId: "budget",
        label: "budget",
        state: "available",
        url: "https://openrouter.ai/settings/keys",
        meters: [{ meterId: "total", label: "Limit", unit: "USD" }],
      },
    ]);
    const [credits] = parseOpenRouterQuota(undefined, { data: { total_credits: 10, total_usage: 10.5 } });
    expect(credits!.state).toBe("exhausted");
    expect(credits!.meters[0]!.remaining).toBe(-0.5);
    expect(credits!.meters[0]!.status).toBe("exceeded");
  });

  test("quotaPoolUrl offers web links only", () => {
    expect(quotaPoolUrl({ url: "https://example.com/usage?tab=1" })).toBe("https://example.com/usage?tab=1");
    expect(quotaPoolUrl({ url: "http://localhost:8080/usage" })).toBe("http://localhost:8080/usage");
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,x",
      "file:///etc/passwd",
      "/usage",
      "example.com",
      "",
      null,
      undefined,
    ]) {
      expect(quotaPoolUrl({ url })).toBeUndefined();
    }
    // Parse as URLs on their own, but as an href on an https page they are relative to it.
    for (const url of ["https:/logout", "https:../admin", "https:logout", " https://example.com/"]) {
      expect(quotaPoolUrl({ url })).toBeUndefined();
    }
    // The parsed form: no line break or tab survives into a link or its tooltip.
    expect(quotaPoolUrl({ url: "HTTPS://Example.com/a\nb" })).toBe("https://example.com/ab");
    // The free-model counter has no page of its own.
    const free = parseOpenRouterQuota(KEY_WITH_LIMIT, CREDITS, NOW).find((p) => p.poolId === "free_models")!;
    expect(free.url).toBeUndefined();
  });

  test("isOpenRouterUrl", () => {
    expect(isOpenRouterUrl("https://openrouter.ai/api/v1")).toBe(true);
    expect(isOpenRouterUrl("https://api.openai.com/v1")).toBe(false);
    expect(isOpenRouterUrl("not a url")).toBe(false);
  });
});

describe("openRouterQuotaError", () => {
  test("maps spent limits to pools, leaves transient and unrelated failures alone", () => {
    expect(
      openRouterQuotaError({
        error: {
          code: 403,
          message: "Org member budget limit exceeded (weekly limit).",
          metadata: {
            limit_source: "openrouter_guardrail_budget",
            scope: "member",
            limit_usd: 50,
            spend_usd: 52,
            resets_at: "2026-10-12T00:00:00.000Z",
          },
        },
      }),
    ).toEqual({ poolId: "member", resetsAt: "2026-10-12T00:00:00.000Z" });
    expect(openRouterQuotaError({ error: { code: 402, metadata: { limit_source: "openrouter_key_limit" } } })).toEqual({
      poolId: "key_limit",
    });
    expect(openRouterQuotaError({ error: { code: 402, metadata: { limit_source: "openrouter_credits" } } })).toEqual({
      poolId: "credits",
    });
    expect(
      openRouterQuotaError({
        error: { code: 402, metadata: { limit_source: "openrouter_credits", reason: "weight_exceeds_budget" } },
      }),
    ).toBeUndefined();
    expect(
      openRouterQuotaError({
        error: {
          code: 402,
          metadata: { limit_source: "openrouter_in_flight_budget", reason: "in_flight_budget_exhausted" },
        },
      }),
    ).toBeUndefined();
    expect(openRouterQuotaError({ error: { code: 429, message: "Rate limit exceeded" } })).toBeUndefined();
    expect(openRouterQuotaError("<html>")).toBeUndefined();
  });
});

// -----------------------------------------------------------------------------
// AcpClient: quotaStatus(), quota/status_update, onNotification
// -----------------------------------------------------------------------------

const POOLS_A: QuotaPool[] = [
  { poolId: "plan", label: "Plan usage", state: "available", meters: [{ meterId: "five_hour", usedPercent: 42 }] },
];
const POOLS_B: QuotaPool[] = [
  { poolId: "plan", label: "Plan usage", state: "exhausted", meters: [{ meterId: "five_hour", usedPercent: 100 }] },
];

/** A scripted agent on a memory transport; `onRequest` answers requests (return `undefined` to skip). */
function mockAgent(
  capabilities: Record<string, unknown>,
  onRequest: (req: JsonRpcRequest, send: (msg: JsonRpcMessage) => void) => unknown,
): { transport: AcpTransport; received: JsonRpcMessage[]; send: (msg: JsonRpcMessage) => void } {
  const [clientSide, agentSide] = createMemoryTransportPair();
  const received: JsonRpcMessage[] = [];
  const send = (msg: JsonRpcMessage) => void agentSide.send(msg);
  agentSide.onMessage((msg) => {
    received.push(msg);
    if (!("method" in msg) || !("id" in msg)) return;
    const req = msg as JsonRpcRequest;
    if (req.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: { protocolVersion: 2, info: { name: "mock", version: "1" }, capabilities },
      });
      return;
    }
    const result = onRequest(req, send);
    if (result !== undefined) send({ jsonrpc: "2.0", id: req.id, result });
  });
  return { transport: clientSide, received, send };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("AcpClient quota status", () => {
  test("quotaStatus() holds the snapshot; quota/status_update replaces it; listeners see both in order", async () => {
    const agent = mockAgent({ quota: {} }, (req) => (req.method === "quota/status" ? { pools: POOLS_A } : undefined));
    using client = new AcpClient(agent.transport);
    const seen: QuotaStatusResponse[] = [];
    client.onQuotaStatus((s) => seen.push(s));
    await client.initialize();
    expect(client.supportsQuota).toBe(true);
    expect(client.quota).toBeNull();

    const snap = await client.quotaStatus();
    expect(snap.pools).toEqual(POOLS_A);
    expect(client.quota?.pools).toEqual(POOLS_A);
    const sent = agent.received.find((m) => "method" in m && m.method === "quota/status") as JsonRpcRequest;
    expect(sent.params).toEqual({});

    agent.send({ jsonrpc: "2.0", method: "quota/status_update", params: { pools: POOLS_B } });
    await tick();
    expect(client.quota?.pools).toEqual(POOLS_B);
    expect(seen.map((s) => s.pools[0]!.state)).toEqual(["available", "exhausted"]);

    // A malformed update is ignored.
    agent.send({ jsonrpc: "2.0", method: "quota/status_update", params: { pools: "x" } });
    await tick();
    expect(client.quota?.pools).toEqual(POOLS_B);
  });

  test("a response then an update in the same tick: the update (received last) wins", async () => {
    const agent = mockAgent({ quota: {} }, (req, send) => {
      if (req.method !== "quota/status") return undefined;
      send({ jsonrpc: "2.0", id: req.id, result: { pools: POOLS_A } });
      send({ jsonrpc: "2.0", method: "quota/status_update", params: { pools: POOLS_B } });
      return undefined;
    });
    using client = new AcpClient(agent.transport);
    await client.initialize();
    const snap = await client.quotaStatus();
    expect(snap.pools).toEqual(POOLS_A);
    await tick();
    expect(client.quota?.pools).toEqual(POOLS_B);
  });

  test("without the capability: quotaStatus() rejects locally, updates are ignored", async () => {
    const agent = mockAgent({}, () => undefined);
    using client = new AcpClient(agent.transport);
    await client.initialize();
    expect(client.supportsQuota).toBe(false);
    const err = await client.quotaStatus().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AcpError);
    expect((err as AcpError).code).toBe(-32601);
    expect(agent.received.some((m) => "method" in m && m.method === "quota/status")).toBe(false);
    agent.send({ jsonrpc: "2.0", method: "quota/status_update", params: { pools: POOLS_A } });
    await tick();
    expect(client.quota).toBeNull();
  });

  test("a malformed quota/status result rejects", async () => {
    const agent = mockAgent({ quota: {} }, () => ({ nope: true }));
    using client = new AcpClient(agent.transport);
    await client.initialize();
    const err = await client.quotaStatus().catch((e: unknown) => e);
    expect((err as AcpError).code).toBe(-32603);
    expect(client.quota).toBeNull();
  });

  test("onNotification sees every notification, e.g. auth/status_update", async () => {
    const agent = mockAgent({ quota: {} }, () => undefined);
    using client = new AcpClient(agent.transport);
    const seen: [string, unknown][] = [];
    client.onNotification((method, params) => seen.push([method, params]));
    client.onNotification(() => {
      throw new Error("a broken observer");
    });
    await client.initialize();
    agent.send({ jsonrpc: "2.0", method: "auth/status_update", params: { accounts: [] } });
    agent.send({ jsonrpc: "2.0", method: "quota/status_update", params: { pools: POOLS_A } });
    await tick();
    expect(seen).toEqual([
      ["auth/status_update", { accounts: [] }],
      ["quota/status_update", { pools: POOLS_A }],
    ]);
    expect(client.quota?.pools).toEqual(POOLS_A); // still handled despite the throwing observer
  });
});

// -----------------------------------------------------------------------------
// AcpSessionStore
// -----------------------------------------------------------------------------

describe("AcpSessionStore quota", () => {
  function storeAgent(capabilities: Record<string, unknown>) {
    let agentSend!: (msg: JsonRpcMessage) => void;
    let quotaCalls = 0;
    const store = new AcpSessionStore({
      createTransport: () => {
        const agent = mockAgent(capabilities, (req) => {
          if (req.method === "session/new") return { sessionId: "s1", configOptions: [] };
          if (req.method === "quota/status") {
            quotaCalls++;
            return { pools: POOLS_A };
          }
          return undefined;
        });
        agentSend = agent.send;
        return agent.transport;
      },
    });
    return { store, send: (m: JsonRpcMessage) => agentSend(m), quotaCalls: () => quotaCalls };
  }

  test("fetched after initialize, replaced on update, refreshed on demand, cleared on reset", async () => {
    const { store, send, quotaCalls } = storeAgent({ quota: {} });
    using _ = store;
    await store.connect();
    await tick();
    expect(quotaCalls()).toBe(1);
    expect(store.getSnapshot().quota?.pools).toEqual(POOLS_A);

    send({ jsonrpc: "2.0", method: "quota/status_update", params: { pools: POOLS_B } });
    await tick();
    expect(store.getSnapshot().quota?.pools).toEqual(POOLS_B);

    await store.refreshQuota();
    expect(quotaCalls()).toBe(2);
    expect(store.getSnapshot().quota?.pools).toEqual(POOLS_A);

    store.reset();
    expect(store.getSnapshot().quota).toBeNull();
  });

  test("null when the agent does not advertise quota", async () => {
    const { store, send, quotaCalls } = storeAgent({});
    using _ = store;
    await store.connect();
    send({ jsonrpc: "2.0", method: "quota/status_update", params: { pools: POOLS_A } });
    await tick();
    await store.refreshQuota();
    expect(quotaCalls()).toBe(0);
    expect(store.getSnapshot().quota).toBeNull();
  });
});

// -----------------------------------------------------------------------------
// BYOK agent: OpenRouter quota
// -----------------------------------------------------------------------------

function sse(chunks: object[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const reply = (text: string) =>
  sse([
    { choices: [{ delta: { content: text }, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cost: 0.5 } },
  ]);

/** OpenRouter: `/key` and `/credits` from the given state, chat replies from `chat`. */
function openRouterFetch(state: { key: unknown; credits: unknown; chat?: () => Response }) {
  const calls: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = String(input);
    calls.push(url.replace("https://openrouter.ai/api/v1", ""));
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    if (url.endsWith("/key") || url.endsWith("/credits")) {
      if (auth !== "Bearer sk-or-test") return new Response("{}", { status: 401 });
      const body = url.endsWith("/key") ? state.key : state.credits;
      return body === null ? new Response("{}", { status: 403 }) : Response.json(body);
    }
    return (state.chat ?? (() => reply("hi")))();
  };
  return { fetch, calls };
}

describe("ByokAcpAgent quota status", () => {
  test("advertises quota for OpenRouter only (and when given a source); quota: false turns it off", async () => {
    const caps = async (options: Partial<ConstructorParameters<typeof ByokAcpAgent>[0]>) => {
      using client = new AcpClient(createByokTransport({ apiKey: "k", model: "m", discoverModels: false, ...options }));
      return (await client.initialize()).capabilities?.quota;
    };
    expect(await caps({})).toEqual({});
    expect(await caps({ quota: false })).toBeUndefined();
    expect(await caps({ provider: "anthropic" })).toBeUndefined();
    expect(await caps({ provider: "gemini" })).toBeUndefined();
    expect(await caps({ baseUrl: "https://api.openai.com/v1" })).toBeUndefined();
    expect(await caps({ baseUrl: "https://api.openai.com/v1", quota: async () => [] })).toEqual({});
  });

  test("quota/status reads OpenRouter's /key and /credits with the user's key", async () => {
    const or = openRouterFetch({ key: KEY_WITH_LIMIT, credits: CREDITS });
    using client = new AcpClient(
      createByokTransport({ apiKey: "sk-or-test", model: "m", discoverModels: false, fetch: or.fetch }),
    );
    await client.initialize();
    const snap = await client.quotaStatus();
    expect(snap.pools.map((p) => p.poolId)).toEqual(["credits", "key_limit", "free_models"]);
    expect(or.calls.sort()).toEqual(["/credits", "/key"]);
  });

  test("/credits refused (management key only, per the docs): the /key pools still come", async () => {
    const or = openRouterFetch({ key: KEY_UNLIMITED, credits: null });
    using client = new AcpClient(
      createByokTransport({ apiKey: "sk-or-test", model: "m", discoverModels: false, fetch: or.fetch }),
    );
    await client.initialize();
    expect((await client.quotaStatus()).pools.map((p) => p.poolId)).toEqual(["free_models"]);
  });

  test("no API key: -32000; both endpoints failing: an error, nothing else breaks", async () => {
    const or = openRouterFetch({ key: KEY_UNLIMITED, credits: CREDITS });
    const transport = createByokTransport({ apiKey: "", model: "m", discoverModels: false, fetch: or.fetch });
    using client = new AcpClient(transport);
    await client.initialize();
    expect(((await client.quotaStatus().catch((e: unknown) => e)) as AcpError).code).toBe(-32000);
    transport.agent.setApiKey("wrong");
    const err = (await client.quotaStatus().catch((e: unknown) => e)) as AcpError;
    expect(err).toBeInstanceOf(AcpError);
    expect(err.message).toContain("401");
    expect(client.quota).toBeNull();
  });

  test("after a turn: quota/status_update when the snapshot changed, none when it did not", async () => {
    const state = { key: KEY_UNLIMITED as unknown, credits: CREDITS as unknown };
    const or = openRouterFetch(state);
    using client = new AcpClient(
      createByokTransport({ apiKey: "sk-or-test", model: "m", discoverModels: false, fetch: or.fetch }),
    );
    const updates: unknown[] = [];
    client.onNotification((method, params) => {
      if (method === "quota/status_update") updates.push(params);
    });
    await client.initialize();
    const { sessionId } = await client.newSession();

    // Before the client asked for a snapshot: no quota reads, no updates.
    await client.prompt(sessionId, "one");
    await tick();
    expect(or.calls.filter((c) => c !== "/chat/completions")).toEqual([]);

    await client.quotaStatus();
    or.calls.length = 0;
    await client.prompt(sessionId, "two"); // nothing changed at OpenRouter
    await tick();
    expect(or.calls.filter((c) => c !== "/chat/completions").sort()).toEqual(["/credits", "/key"]);
    expect(updates).toEqual([]);

    state.credits = { data: { total_credits: 45, total_usage: 35.158437883 } };
    await client.prompt(sessionId, "three");
    await tick();
    expect(updates.length).toBe(1);
    expect(client.quota?.pools[0]!.meters[0]!.used).toBe(35.158437883);

    await client.prompt(sessionId, "four"); // unchanged again
    await tick();
    expect(updates.length).toBe(1);
  });

  test("a spent budget (403 with limit_source) fails the turn with QUOTA_EXCEEDED, the snapshot first", async () => {
    const state = {
      key: KEY_UNLIMITED as unknown,
      credits: CREDITS as unknown,
      chat: () => reply("hi"),
    };
    const or = openRouterFetch(state);
    using client = new AcpClient(
      createByokTransport({ apiKey: "sk-or-test", model: "m", discoverModels: false, fetch: or.fetch }),
    );
    const order: string[] = [];
    client.onNotification((method, params) => {
      if (method === "quota/status_update") order.push("quota");
      if (method === "session/update" && (params as { update: { state?: string } }).update.state === "idle") {
        order.push("idle");
      }
    });
    await client.initialize();
    await client.quotaStatus();
    const { sessionId } = await client.newSession();

    state.key = KEY_WITH_BUDGETS;
    state.chat = () =>
      Response.json(
        {
          error: {
            code: 403,
            message: "Org member budget limit exceeded (weekly limit).",
            metadata: {
              limit_source: "openrouter_guardrail_budget",
              scope: "member",
              limit_usd: 50,
              spend_usd: 52,
              resets_at: "2026-10-12T00:00:00.000Z",
            },
          },
        },
        { status: 403 },
      );
    const err = (await client.prompt(sessionId, "spend").catch((e: unknown) => e)) as AcpError;
    expect(err).toBeInstanceOf(AcpError);
    expect(err.code).toBe(QUOTA_EXCEEDED);
    expect(err.data).toEqual({ poolId: "member", meterId: "weekly", resetsAt: "2026-10-12T00:00:00.000Z" });
    expect(order).toEqual(["quota", "idle"]);
    expect(client.quota?.pools.find((p) => p.poolId === "member")?.state).toBe("exhausted");
  });

  test("a quota error without a snapshot names no pool; other HTTP errors keep their code", async () => {
    const state = { key: KEY_UNLIMITED as unknown, credits: CREDITS as unknown, chat: () => reply("x") };
    const or = openRouterFetch(state);
    using client = new AcpClient(
      createByokTransport({ apiKey: "sk-or-test", model: "m", discoverModels: false, fetch: or.fetch }),
    );
    await client.initialize();
    const { sessionId } = await client.newSession();
    state.chat = () =>
      Response.json({ error: { code: 402, metadata: { limit_source: "openrouter_key_limit" } } }, { status: 402 });
    const err = (await client.prompt(sessionId, "a").catch((e: unknown) => e)) as AcpError;
    expect(err.code).toBe(QUOTA_EXCEEDED);
    expect(err.data).toEqual({});

    state.chat = () => Response.json({ error: { code: 429, message: "Rate limit exceeded" } }, { status: 429 });
    const err2 = (await client.prompt(sessionId, "b").catch((e: unknown) => e)) as AcpError;
    expect(err2.code).toBe(-32429);
  });

  test("setApiKey: another account's snapshot is sent; a removed key sends empty pools", async () => {
    const or = openRouterFetch({ key: KEY_WITH_LIMIT, credits: CREDITS });
    const transport = createByokTransport({ apiKey: "wrong", model: "m", discoverModels: false, fetch: or.fetch });
    using client = new AcpClient(transport);
    await client.initialize();
    expect(((await client.quotaStatus().catch((e: unknown) => e)) as AcpError).message).toContain("401");
    transport.agent.setApiKey("sk-or-test"); // the client asked: the new account's quota is pushed
    for (let i = 0; i < 50 && !client.quota; i++) await tick();
    expect(client.quota?.pools.length).toBe(3);
    transport.agent.setApiKey("");
    await tick();
    expect(client.quota?.pools).toEqual([]);
  });

  test("the store shows the BYOK agent's quota after connect", async () => {
    const or = openRouterFetch({ key: KEY_WITH_LIMIT, credits: CREDITS });
    using store = new AcpSessionStore({
      createTransport: () =>
        createByokTransport({ apiKey: "sk-or-test", model: "m", discoverModels: false, fetch: or.fetch }),
    });
    await store.connect();
    for (let i = 0; i < 50 && !store.getSnapshot().quota; i++) await tick();
    expect(store.getSnapshot().quota?.pools.map((p) => p.poolId)).toEqual(["credits", "key_limit", "free_models"]);
  });
});

describe("fetchOpenRouterQuota", () => {
  test("caller headers win and both failures reject", async () => {
    const seen: Record<string, string>[] = [];
    const fetch: FetchLike = async (_url, init) => {
      seen.push(init?.headers as Record<string, string>);
      return new Response("nope", { status: 500 });
    };
    const err = await fetchOpenRouterQuota({
      baseUrl: "https://openrouter.ai/api/v1/",
      apiKey: "k",
      headers: { Authorization: "Bearer other" },
      fetch,
    }).catch((e: unknown) => e);
    expect(String(err)).toContain("500");
    expect(seen[0]).toEqual({ accept: "application/json", Authorization: "Bearer other" });
  });
});
