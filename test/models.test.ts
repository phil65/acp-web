import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  AcpSessionStore,
  addUsage,
  applyUsageUpdate,
  createByokTransport,
  describeModel,
  fetchModelList,
  findModelOption,
  isChatModel,
  parseModelList,
  type FetchLike,
  type SessionConfigOption,
  type SessionUpdate,
} from "../src/index.js";

// Trimmed entries in the shapes the live APIs return (checked 2026-12-08).
const OPENROUTER_ENTRY = {
  id: "anthropic/claude-sonnet-4",
  canonical_slug: "anthropic/claude-sonnet-4-20250514",
  name: "Anthropic: Claude Sonnet 4",
  description: "Balanced model.",
  context_length: 200000,
  architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
  pricing: { prompt: "0.000003", completion: "0.000015" },
  top_provider: { context_length: 200000, max_completion_tokens: 64000 },
  supported_parameters: ["tools", "reasoning"],
};
const OPENROUTER_AUTO = {
  id: "openrouter/auto",
  name: "Auto Router",
  architecture: { output_modalities: ["text"] },
  pricing: { prompt: "-1", completion: "-1" },
};
const OPENROUTER_IMAGE_ONLY = {
  id: "black-forest-labs/flux",
  architecture: { output_modalities: ["image"] },
};
const VERCEL_ENTRY = {
  id: "alibaba/qwen-3-14b",
  object: "model",
  owned_by: "alibaba",
  name: "Qwen3-14B",
  context_window: 40960,
  max_tokens: 16384,
  type: "language",
  modalities: { input: ["text"], output: ["text"] },
  pricing: { input: "0.00000012", output: "0.00000024" },
};
const VERCEL_EMBEDDING = { id: "openai/text-embedding-3-small", type: "embedding" };

describe("parseModelList", () => {
  test("reads OpenRouter's fields", () => {
    const [m] = parseModelList({ data: [OPENROUTER_ENTRY] });
    expect(m).toEqual({
      id: "anthropic/claude-sonnet-4",
      name: "Anthropic: Claude Sonnet 4",
      description: "Balanced model.",
      contextLength: 200000,
      maxOutputTokens: 64000,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      pricing: { prompt: 0.000003, completion: 0.000015 },
    });
  });

  test("reads Vercel AI Gateway's spellings of the same facts", () => {
    const [m] = parseModelList({ object: "list", data: [VERCEL_ENTRY] });
    expect(m).toEqual({
      id: "alibaba/qwen-3-14b",
      name: "Qwen3-14B",
      contextLength: 40960,
      maxOutputTokens: 16384,
      inputModalities: ["text"],
      outputModalities: ["text"],
      pricing: { prompt: 0.00000012, completion: 0.00000024 },
      type: "language",
    });
  });

  test("plain OpenAI gives ids only; Anthropic display_name; Gemini models/ names", () => {
    expect(parseModelList({ data: [{ id: "gpt-4.1", object: "model", owned_by: "system" }] })).toEqual([
      { id: "gpt-4.1" },
    ]);
    expect(
      parseModelList({ data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5", type: "model" }] }),
    ).toEqual([{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", type: "model" }]);
    expect(
      parseModelList({
        models: [
          {
            name: "models/gemini-2.5-pro",
            displayName: "Gemini 2.5 Pro",
            inputTokenLimit: 1048576,
            outputTokenLimit: 65536,
            supportedGenerationMethods: ["generateContent", "countTokens"],
          },
        ],
      }),
    ).toEqual([
      {
        id: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        contextLength: 1048576,
        maxOutputTokens: 65536,
        supportedMethods: ["generateContent", "countTokens"],
      },
    ]);
  });

  test("skips entries without an id, duplicates and negative (variable) prices", () => {
    const models = parseModelList({ data: [OPENROUTER_AUTO, { name: "" }, 3, OPENROUTER_AUTO] });
    expect(models).toEqual([{ id: "openrouter/auto", name: "Auto Router", outputModalities: ["text"] }]);
    expect(parseModelList("nope")).toEqual([]);
    // Blank numbers are no numbers (no "free", the next field is read); empty lists say "none".
    expect(
      parseModelList([
        { id: "v/m", pricing: { prompt: "", completion: " " }, context_length: "", context_window: 128000 },
      ]),
    ).toEqual([{ id: "v/m", contextLength: 128000 }]);
    expect(isChatModel(parseModelList([{ id: "v/x", architecture: { output_modalities: [] } }])[0]!)).toBe(false);
    // A null or empty id falls back to Gemini's name; "models/" alone is no id.
    expect(
      parseModelList([{ id: null, name: "models/gemini-x", displayName: "Gemini X" }, { name: "models/" }]),
    ).toEqual([{ id: "gemini-x", name: "Gemini X" }]);
  });
});

describe("isChatModel", () => {
  test("uses what the list says, and the id only when it says nothing", () => {
    const keep = (entry: object) => isChatModel(parseModelList([entry])[0]!);
    expect(keep(OPENROUTER_ENTRY)).toBe(true);
    expect(keep({ ...OPENROUTER_ENTRY, endpoints: ["/api/v1/chat/completions", "/api/v1/messages"] })).toBe(true);
    expect(keep({ ...OPENROUTER_ENTRY, id: "openai/gpt-x:batch", endpoints: ["/api/v1/batches"] })).toBe(false);
    // Image models are served over chat/completions too: the endpoint alone doesn't make a chat model.
    expect(keep({ ...OPENROUTER_IMAGE_ONLY, endpoints: ["/api/v1/chat/completions"] })).toBe(false);
    expect(keep(OPENROUTER_IMAGE_ONLY)).toBe(false);
    expect(keep(VERCEL_ENTRY)).toBe(true);
    expect(keep(VERCEL_EMBEDDING)).toBe(false);
    expect(keep({ name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] })).toBe(false);
    expect(keep({ id: "gpt-4.1" })).toBe(true);
    expect(keep({ id: "text-embedding-3-large" })).toBe(false);
    expect(keep({ id: "whisper-1" })).toBe(false);
    expect(keep({ id: "gpt-image-1" })).toBe(false);
    expect(keep({ id: "nomic-embed-text:latest" })).toBe(false);
    expect(keep({ id: "qwen2.5-coder:14b" })).toBe(true);
  });
});

test("describeModel: context and price per 1M tokens", () => {
  const [m] = parseModelList([OPENROUTER_ENTRY]);
  expect(describeModel(m!)).toBe("200K context · $3 / $15 per 1M tokens");
  expect(describeModel({ id: "x", contextLength: 1048576, pricing: { prompt: 0, completion: 0 } })).toBe(
    "1M context · free",
  );
  expect(describeModel({ id: "x" })).toBeUndefined();
});

describe("benchmarks", () => {
  // Trimmed entry of the live list (checked 2026-12-28), plus what is no result.
  const entry = {
    id: "anthropic/claude-opus-5.6",
    context_length: 1000000,
    benchmarks: {
      design_arena: [
        { arena: "models", category: "3d", elo: 1521, win_rate: 70, rank: 2 },
        { arena: "models", category: "gamedev", elo: 1527, win_rate: 74.9, rank: 2 },
        { arena: "agents", category: "webapps", elo: 1300 },
        { arena: "models", category: "svg", elo: null },
        { arena: "__proto__", category: "polluted", elo: 1 },
        null,
      ],
      artificial_analysis: { intelligence_index: 65, coding_index: null, openness_index: 44, coding_agent_index: 60 },
    },
  };
  const line = "1M context · coding 60, intelligence 65 (Artificial Analysis)";

  test("read from OpenRouter's list", () => {
    const [m] = parseModelList([entry]);
    expect(m?.benchmarks?.indexes).toEqual({ intelligence: 65, coding_agent: 60 });
    expect(m?.benchmarks?.elo?.models).toEqual({ "3d": 1521, gamedev: 1527 });
    expect(m?.benchmarks?.elo?.agents).toEqual({ webapps: 1300 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    for (const benchmarks of [undefined, null, [], {}, { design_arena: [], artificial_analysis: null }]) {
      expect(parseModelList([{ id: "x", benchmarks }])[0]).toEqual({ id: "x" });
    }
  });

  test("in the description only when asked for", () => {
    const [m] = parseModelList([entry]);
    expect(describeModel(m!)).toBe("1M context");
    expect(describeModel(m!, { benchmarks: true })).toBe(line);
    expect(describeModel({ id: "x", benchmarks: { indexes: { coding_agent: 0 } } }, { benchmarks: true })).toBe(
      "coding 0 (Artificial Analysis)",
    );
    expect(describeModel({ id: "x", benchmarks: { indexes: { legal: 1 } } }, { benchmarks: true })).toBeUndefined();
  });

  test("the Model option has them in _meta, and in the description with describeBenchmarks", async () => {
    const availableModels = parseModelList([entry, { id: "plain" }]);
    for (const describeBenchmarks of [undefined, true]) {
      const transport = createByokTransport({ apiKey: "k", model: "plain", availableModels, describeBenchmarks });
      using client = new AcpClient(transport);
      await client.initialize();
      const { configOptions } = await client.newSession({});
      const choices = findModelOption(configOptions)!.choices;
      expect(choices[0]?._meta).toEqual({ "acp-web/benchmarks": availableModels[0]!.benchmarks });
      expect(choices[0]?.description).toBe(describeBenchmarks ? line : "1M context");
      expect(choices[1]).toEqual({ value: "plain", name: "plain" });
    }
  });
});

describe("fetchModelList", () => {
  function recordingFetch(body: unknown) {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response(JSON.stringify(body), { status: 200 });
    };
    return { calls, fetch };
  }

  test("OpenAI-compatible: GET {baseUrl}/models, Bearer only with a key", async () => {
    const { calls, fetch } = recordingFetch({ data: [VERCEL_ENTRY] });
    const models = await fetchModelList({ baseUrl: "https://ai-gateway.vercel.sh/v1/", fetch });
    expect(models.map((m) => m.id)).toEqual(["alibaba/qwen-3-14b"]);
    expect(calls[0]?.url).toBe("https://ai-gateway.vercel.sh/v1/models");
    expect(calls[0]?.headers.authorization).toBeUndefined();
    await fetchModelList({ baseUrl: "https://api.openai.com/v1", apiKey: "sk", fetch });
    expect(calls[1]?.headers.authorization).toBe("Bearer sk");
  });

  test("Anthropic and Gemini get their own auth headers", async () => {
    const { calls, fetch } = recordingFetch({ data: [] });
    await fetchModelList({ baseUrl: "https://api.anthropic.com/v1", apiKey: "a", protocol: "anthropic", fetch });
    expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(calls[0]?.headers["x-api-key"]).toBe("a");
    expect(calls[0]?.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    await fetchModelList({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "g",
      protocol: "gemini",
      fetch,
    });
    expect(calls[1]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
    expect(calls[1]?.headers["x-goog-api-key"]).toBe("g");
  });

  test("the caller's headers replace ours whatever their case", async () => {
    const { calls, fetch } = recordingFetch({ data: [] });
    await fetchModelList({
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: "a",
      protocol: "anthropic",
      headers: { "Anthropic-Version": "2024-06-01" },
      fetch,
    });
    expect(calls[0]?.headers["anthropic-version"]).toBeUndefined();
    expect(calls[0]?.headers["Anthropic-Version"]).toBe("2024-06-01");
  });

  test("a failed request rejects", async () => {
    const fetch: FetchLike = async () => new Response("no", { status: 401 });
    await expect(fetchModelList({ baseUrl: "https://x.invalid/v1", fetch })).rejects.toThrow("401");
  });
});

describe("BYOK model discovery", () => {
  function modelOption(options: SessionConfigOption[] | undefined) {
    const opt = options?.find((o) => o.configId === "model");
    if (!opt || opt.type !== "select") throw new Error("no model option");
    return opt;
  }

  function flatValues(opt: ReturnType<typeof modelOption>): string[] {
    return opt.options.flatMap((o) => ("options" in o ? o.options.map((c) => c.value) : [o.value]));
  }

  function nextConfigUpdate(client: AcpClient): Promise<SessionConfigOption[]> {
    return new Promise((resolve) => {
      const off = client.onUpdate(({ update }: { update: SessionUpdate }) => {
        if (update.sessionUpdate === "config_option_update") {
          off();
          resolve(update.configOptions);
        }
      });
    });
  }

  const manyModels = Array.from({ length: 25 }, (_, i) => ({
    // OpenRouter's "latest" aliases start with "~" and belong to their vendor's group.
    id: `${i === 24 ? "~" : ""}${i % 2 ? "openai" : "anthropic"}/model-${i}`,
    name: `Model ${i}`,
    architecture: { output_modalities: ["text"] },
  }));

  test("the session starts with availableModels; the provider's list follows as an update, grouped", async () => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ data: [...manyModels, OPENROUTER_IMAGE_ONLY, OPENROUTER_ENTRY] }));
    };
    using client = new AcpClient(
      createByokTransport({
        apiKey: "k",
        model: "anthropic/claude-sonnet-4",
        availableModels: [{ id: "anthropic/claude-sonnet-4", name: "Sonnet (preset)" }],
        discoverModels: true, // the presets are only the fallback
        fetch,
      }),
    );
    await client.initialize();
    const updated = nextConfigUpdate(client);
    const session = await client.newSession({});
    expect(flatValues(modelOption(session.configOptions))).toEqual(["anthropic/claude-sonnet-4"]);

    const opt = modelOption(await updated);
    expect(urls).toEqual(["https://openrouter.ai/api/v1/models"]);
    expect(opt.currentValue).toBe("anthropic/claude-sonnet-4");
    const groups = opt.options as { groupId: string; options: { value: string; description?: string }[] }[];
    expect(groups.map((g) => g.groupId)).toEqual(["anthropic", "openai"]);
    const values = flatValues(opt);
    expect(values).toHaveLength(26); // 25 + Sonnet; the image-only model is filtered out
    expect(values).not.toContain("black-forest-labs/flux");
    const sonnet = groups[0]!.options.find((o) => o.value === "anthropic/claude-sonnet-4");
    expect(sonnet?.description).toBe("200K context · $3 / $15 per 1M tokens\n\nBalanced model.");

    // Picking a discovered model works like any other choice.
    const res = await client.setConfigOption(session.sessionId, "model", "openai/model-1");
    expect(modelOption(res.configOptions).currentValue).toBe("openai/model-1");
  });

  test("fallbackModels: the first listed one replaces a model that the list lacks", async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    };
    const run = async (options: object) => {
      using client = new AcpClient(
        createByokTransport({
          apiKey: "k",
          model: "retired",
          fetch: async () => new Response(JSON.stringify({ data: [{ id: "a" }, { id: "b" }, { id: "c" }] })),
          ...options,
        }),
      );
      await client.initialize();
      const updated = nextConfigUpdate(client);
      const cached = store.size > 0;
      const session = await client.newSession({});
      if (cached) return modelOption(session.configOptions).currentValue;
      const first = modelOption(await updated).currentValue;
      const next = await client.newSession({});
      expect(modelOption(next.configOptions).currentValue).toBe(first);
      return first;
    };
    expect(await run({ fallbackModels: ["gone", "c", "b"] })).toBe("c");
    expect(await run({ fallbackModels: ["gone"] })).toBe("retired");
    expect(await run({})).toBe("retired");
    expect(await run({ model: "a", fallbackModels: ["b"] })).toBe("a");
    expect(await run({ fallbackModels: ["b"], storage })).toBe("b");
    expect(await run({ fallbackModels: ["b"], storage })).toBe("b"); // from the cached list
  });

  test("a list that fails to load leaves availableModels, without an update", async () => {
    let updates = 0;
    const fetch: FetchLike = async () => new Response("unauthorized", { status: 401 });
    using client = new AcpClient(
      createByokTransport({
        apiKey: "",
        model: "gpt-4.1",
        availableModels: [{ id: "gpt-4.1" }, { id: "o3" }],
        discoverModels: true,
        fetch,
      }),
    );
    client.onUpdate(({ update }) => {
      if (update.sessionUpdate === "config_option_update") updates++;
    });
    await client.initialize();
    const session = await client.newSession({});
    await new Promise((r) => setTimeout(r, 20));
    expect(flatValues(modelOption(session.configOptions))).toEqual(["gpt-4.1", "o3"]);
    expect(updates).toBe(0);
  });

  test("a loaded list is cached in storage and used at once by the next agent", async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    let fetches = 0;
    const fetch: FetchLike = async () => {
      fetches++;
      return new Response(JSON.stringify({ data: [VERCEL_ENTRY, OPENROUTER_ENTRY] }));
    };
    const opts = {
      apiKey: "k",
      model: "alibaba/qwen-3-14b",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      storage,
      fetch,
    };
    {
      using client = new AcpClient(createByokTransport(opts));
      await client.initialize();
      const updated = nextConfigUpdate(client);
      await client.newSession({});
      await updated;
    }
    using client = new AcpClient(createByokTransport(opts));
    await client.initialize();
    const session = await client.newSession({});
    expect(flatValues(modelOption(session.configOptions))).toEqual(["alibaba/qwen-3-14b", "anthropic/claude-sonnet-4"]);
    expect(fetches).toBe(1);
  });

  test("a curated availableModels list stays curated unless discoverModels is true", async () => {
    let fetches = 0;
    using client = new AcpClient(
      createByokTransport({
        apiKey: "k",
        model: "a",
        availableModels: [{ id: "a" }, { id: "b" }],
        fetch: async () => {
          fetches++;
          return new Response(JSON.stringify({ data: [VERCEL_ENTRY] }));
        },
      }),
    );
    await client.initialize();
    const session = await client.newSession({});
    await new Promise((r) => setTimeout(r, 20));
    expect(flatValues(modelOption(session.configOptions))).toEqual(["a", "b"]);
    expect(fetches).toBe(0);
  });

  test("setApiKey loads a list that failed without a key, and sends it to the open session", async () => {
    let key = "";
    const fetch: FetchLike = async (_url, init) => {
      key = String((init?.headers as Record<string, string>).authorization ?? "");
      return key
        ? new Response(JSON.stringify({ data: [{ id: "a" }, { id: "b" }] }))
        : new Response("no key", { status: 401 });
    };
    const transport = createByokTransport({ apiKey: "", model: "a", fetch });
    using client = new AcpClient(transport);
    await client.initialize();
    const session = await client.newSession({});
    await new Promise((r) => setTimeout(r, 10));
    expect(flatValues(modelOption(session.configOptions))).toEqual(["a"]);
    const updated = nextConfigUpdate(client);
    transport.agent.setApiKey("sk");
    expect(flatValues(modelOption(await updated))).toEqual(["a", "b"]);
    expect(key).toBe("Bearer sk");
  });

  test("a throwing modelFilter leaves the session's list as it was", async () => {
    const lists: string[][] = [];
    using client = new AcpClient(
      createByokTransport({
        apiKey: "k",
        model: "a",
        fetch: async () => new Response(JSON.stringify({ data: [{ id: "x" }] })),
        modelFilter: () => {
          throw new Error("bad filter");
        },
      }),
    );
    client.onUpdate(({ update }) => {
      if (update.sessionUpdate === "config_option_update") lists.push(flatValues(modelOption(update.configOptions)));
    });
    await client.initialize();
    await client.newSession({});
    await new Promise((r) => setTimeout(r, 20));
    expect(lists.every((l) => l.length === 1 && l[0] === "a")).toBe(true);
    // Later sessions still open, with the given models.
    const later = await client.newSession({});
    expect(flatValues(modelOption(later.configOptions))).toEqual(["a"]);
  });

  test("a source that throws synchronously does not fail the session", async () => {
    using client = new AcpClient(
      createByokTransport({
        apiKey: "k",
        model: "a",
        discoverModels: () => {
          throw new Error("boom");
        },
      }),
    );
    await client.initialize();
    const session = await client.newSession({});
    expect(flatValues(modelOption(session.configOptions))).toEqual(["a"]);
  });

  test("discoverModels takes your own source; false turns discovery off", async () => {
    using custom = new AcpClient(
      createByokTransport({
        apiKey: "k",
        model: "a",
        fetch: async () => {
          throw new Error("not used");
        },
        discoverModels: async ({ baseUrl }) => [{ id: "a" }, { id: "b", name: `from ${baseUrl}` }],
      }),
    );
    await custom.initialize();
    const updated = nextConfigUpdate(custom);
    await custom.newSession({});
    const opt = modelOption(await updated);
    expect(opt.options).toEqual([
      { value: "a", name: "a" },
      { value: "b", name: "from https://openrouter.ai/api/v1" },
    ]);

    let fetches = 0;
    using off = new AcpClient(
      createByokTransport({
        apiKey: "k",
        model: "a",
        discoverModels: false,
        fetch: async () => {
          fetches++;
          return new Response("{}");
        },
      }),
    );
    await off.initialize();
    await off.newSession({});
    await new Promise((r) => setTimeout(r, 20));
    expect(fetches).toBe(0);
  });
});

test("asks OpenRouter to cache prompts for Claude only, and other servers never", async () => {
  const cacheFor = async (model: string, baseUrl?: string) => {
    let body: Record<string, unknown> = {};
    const fetch: FetchLike = async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
    };
    const options = { apiKey: "k", model, fetch, discoverModels: false, quota: false, ...(baseUrl ? { baseUrl } : {}) };
    using client = new AcpClient(createByokTransport(options));
    await client.initialize();
    await client.prompt((await client.newSession()).sessionId, "hi");
    return body.cache_control;
  };
  expect(await cacheFor("anthropic/claude-sonnet-5.6")).toEqual({ type: "ephemeral" });
  expect(await cacheFor("openai/gpt-6.2-sol")).toBeUndefined();
  expect(await cacheFor("anthropic/claude-sonnet-5.6", "http://localhost:4000/v1")).toBeUndefined();
});

describe("BYOK Effort option (OpenRouter's reasoning levels)", () => {
  const REASONING_MODEL = {
    id: "openai/gpt-5",
    name: "OpenAI: GPT-5",
    architecture: { output_modalities: ["text"] },
    reasoning: { supported_efforts: ["high", "low", "medium", "minimal"], default_effort: "medium" },
  };
  const PLAIN_MODEL = { id: "meta/llama", architecture: { output_modalities: ["text"] } };

  test("parsed from reasoning.supported_efforts, least to most", () => {
    const [m] = parseModelList([REASONING_MODEL]);
    expect(m?.reasoningEfforts).toEqual(["minimal", "low", "medium", "high"]);
    expect(m?.defaultEffort).toBe("medium");
    expect(parseModelList([{ id: "x", reasoning: { supported_efforts: [] } }])[0]?.reasoningEfforts).toBeUndefined();
  });

  function setup(provider?: "anthropic") {
    const bodies: Record<string, unknown>[] = [];
    const fetch: FetchLike = async (url, init) => {
      if (String(url).endsWith("/models") || String(url).includes("/models?")) {
        return new Response(JSON.stringify({ data: [REASONING_MODEL, PLAIN_MODEL] }));
      }
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    };
    const client = new AcpClient(
      createByokTransport({ apiKey: "k", model: "openai/gpt-5", fetch, ...(provider ? { provider } : {}) }),
    );
    return { client, bodies };
  }

  function option(options: SessionConfigOption[] | undefined, id: string) {
    return options?.find((o) => o.configId === id);
  }

  test("shown for a model with levels, sent as reasoning.effort, not sent for a model without", async () => {
    const { client, bodies } = setup();
    using _ = client;
    await client.initialize();
    const listed = new Promise<SessionConfigOption[]>((resolve) => {
      const off = client.onUpdate(({ update }) => {
        if (update.sessionUpdate === "config_option_update") {
          off();
          resolve(update.configOptions);
        }
      });
    });
    const session = await client.newSession({});
    expect(option(session.configOptions, "effort")).toBeUndefined(); // no list yet: no levels known
    const effort = option(await listed, "effort");
    expect(effort).toMatchObject({ category: "thought_level", type: "select", currentValue: "default" });
    expect(effort?.type === "select" && effort.options).toEqual([
      { value: "default", name: "Default (medium)" },
      { value: "minimal", name: "minimal" },
      { value: "low", name: "low" },
      { value: "medium", name: "medium" },
      { value: "high", name: "high" },
    ]);

    await client.prompt(session.sessionId, "hi");
    expect(bodies[0]?.reasoning).toBeUndefined(); // default: nothing sent

    const res = await client.setConfigOption(session.sessionId, "effort", "high");
    expect(option(res.configOptions, "effort")?.currentValue).toBe("high");
    await client.prompt(session.sessionId, "again");
    expect(bodies[1]?.reasoning).toEqual({ effort: "high" });

    await expect(client.setConfigOption(session.sessionId, "effort", "ultra")).rejects.toThrow("not offered");

    const plain = await client.setConfigOption(session.sessionId, "model", "meta/llama");
    expect(option(plain.configOptions, "effort")).toBeUndefined();
    await client.prompt(session.sessionId, "plain");
    expect(bodies[2]?.reasoning).toBeUndefined();
    // A model without levels doesn't get it sent, but the pick is kept for the way back.
    const back = await client.setConfigOption(session.sessionId, "model", "openai/gpt-5");
    expect(option(back.configOptions, "effort")?.currentValue).toBe("high");
  });

  test("not offered over the Anthropic or Gemini wire (their fields differ)", async () => {
    const { client } = setup("anthropic");
    using _ = client;
    await client.initialize();
    const session = await client.newSession({});
    await new Promise((r) => setTimeout(r, 20));
    const again = await client.setConfigOption(session.sessionId, "model", "openai/gpt-5");
    expect(option(again.configOptions, "effort")).toBeUndefined();
  });
});

describe("BYOK usage and cost (ACP usage_update)", () => {
  const MODEL = {
    id: "openai/gpt-oss-20b",
    context_length: 131072,
    architecture: { output_modalities: ["text"] },
  };
  // A streamed response's last chunk in OpenRouter's shape (checked live 2026-12-09).
  function usageChunk(cost: number) {
    return {
      choices: [],
      usage: {
        prompt_tokens: 70,
        completion_tokens: 17,
        total_tokens: 87,
        cost,
        prompt_tokens_details: { cached_tokens: 64, cache_write_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 3 },
      },
    };
  }

  /** What one model call of `usageChunk` used, and the session's total after `calls` of them. */
  const CALL = {
    inputTokens: 70,
    outputTokens: 17,
    totalTokens: 87,
    thoughtTokens: 3,
    cachedReadTokens: 64,
    cachedWriteTokens: 0,
  };
  function total(calls: number) {
    const sum = Object.fromEntries(Object.entries(CALL).map(([k, v]) => [k, v * calls])) as typeof CALL;
    return { ...sum, models: [{ model: MODEL.id, usage: sum }] };
  }

  function setup(listModels = true) {
    let calls = 0;
    const fetch: FetchLike = async (url) => {
      if (String(url).endsWith("/models")) {
        return listModels ? new Response(JSON.stringify({ data: [MODEL] })) : new Response("no list", { status: 404 });
      }
      calls++;
      const chunks = [
        { choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] },
        usageChunk(calls === 1 ? 0.000002214 : 0.000001),
      ];
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    };
    const transport = createByokTransport({ apiKey: "k", model: MODEL.id, fetch });
    return { client: new AcpClient(transport) };
  }

  test("turn usage has reasoning and cache tokens; usage_update has context and the summed cost", async () => {
    const { client } = setup();
    using _ = client;
    const updates: SessionUpdate[] = [];
    const calls: SessionUpdate[] = [];
    client.onUpdate(({ update }) => {
      if (update.sessionUpdate === "usage_update") updates.push(update);
      if (update.sessionUpdate === "token_usage") calls.push(update);
    });
    await client.initialize();
    const session = await client.newSession({});
    await new Promise((r) => setTimeout(r, 20)); // model list with the context window

    const turn = await client.prompt(session.sessionId, "hi");
    expect(turn.usage).toEqual(CALL);
    // Each model call is reported once, with its model (and without the API's cost field).
    expect(calls).toEqual([{ sessionUpdate: "token_usage", usage: CALL, model: MODEL.id }]);
    expect(updates.at(-1)).toEqual({
      sessionUpdate: "usage_update",
      used: 87,
      size: 131072,
      cost: { amount: 0.000002214, currency: "USD" },
      cumulativeUsage: total(1),
    });

    const again = await client.prompt(session.sessionId, "again");
    expect(again.usage).toEqual(CALL); // the turn's own calls, not the session's
    expect(calls).toHaveLength(2);
    // Cost and the token total are the session's (ACP: cumulative), not the last turn's.
    expect(updates.at(-1)).toMatchObject({
      used: 87,
      cost: { amount: 0.000003214, currency: "USD" },
      cumulativeUsage: total(2),
    });
  });

  test("a model switch while a call streams does not move that call's tokens to the new model", async () => {
    let switchModel: (() => Promise<unknown>) | undefined;
    const fetch: FetchLike = async (url) => {
      if (String(url).endsWith("/models")) return new Response(JSON.stringify({ data: [MODEL] }));
      await switchModel?.(); // the request for MODEL is out; the user picks another model
      const chunks = [{ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }, usageChunk(0.000001)];
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    };
    using client = new AcpClient(createByokTransport({ apiKey: "k", model: MODEL.id, fetch }));
    const updates: SessionUpdate[] = [];
    client.onUpdate(({ update }) => {
      if (update.sessionUpdate === "token_usage" || update.sessionUpdate === "usage_update") updates.push(update);
    });
    await client.initialize();
    const session = await client.newSession({});
    switchModel = () => {
      switchModel = undefined;
      return client.setConfigOption(session.sessionId, "model", "other/model");
    };
    await client.prompt(session.sessionId, "hi");
    expect(updates.find((u) => u.sessionUpdate === "token_usage")).toMatchObject({ model: MODEL.id });
    expect(updates.filter((u) => u.sessionUpdate === "usage_update").at(-1)).toMatchObject({
      cumulativeUsage: { models: [{ model: MODEL.id }] },
    });
  });

  test("usage kept before the model list arrived is reported once it does", async () => {
    let releaseList!: () => void;
    const listGate = new Promise<void>((r) => (releaseList = r));
    const fetch: FetchLike = async (url) => {
      if (String(url).endsWith("/models")) {
        await listGate;
        return new Response(JSON.stringify({ data: [MODEL] }));
      }
      return new Response(
        [{ choices: [{ delta: { content: "x" }, finish_reason: "stop" }] }, usageChunk(0.5)]
          .map((c) => `data: ${JSON.stringify(c)}\n\n`)
          .join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    };
    using client = new AcpClient(createByokTransport({ apiKey: "k", model: MODEL.id, fetch }));
    const updates: SessionUpdate[] = [];
    client.onUpdate(({ update }) => {
      if (update.sessionUpdate === "usage_update") updates.push(update);
    });
    await client.initialize();
    const session = await client.newSession({});
    await client.prompt(session.sessionId, "hi"); // answered before the list: no window yet
    expect(updates).toEqual([
      {
        sessionUpdate: "usage_update",
        used: 87,
        size: null,
        cost: { amount: 0.5, currency: "USD" },
        cumulativeUsage: total(1),
      },
    ]);
    releaseList();
    await new Promise((r) => setTimeout(r, 20));
    expect(updates.at(-1)).toEqual({
      sessionUpdate: "usage_update",
      used: 87,
      size: 131072,
      cost: { amount: 0.5, currency: "USD" },
      cumulativeUsage: total(1),
    });
  });

  test("without a known context window usage_update has `size: null`", async () => {
    const { client } = setup(false);
    using _ = client;
    const updates: SessionUpdate[] = [];
    client.onUpdate(({ update }) => {
      if (update.sessionUpdate === "usage_update") updates.push(update);
    });
    await client.initialize();
    const session = await client.newSession({});
    const turn = await client.prompt(session.sessionId, "hi");
    expect(turn.usage?.thoughtTokens).toBe(3);
    expect(updates).toEqual([
      {
        sessionUpdate: "usage_update",
        used: 87,
        size: null,
        cost: { amount: 0.000002214, currency: "USD" },
        cumulativeUsage: total(1),
      },
    ]);
  });

  test("switching to a model without a known window clears `size`", async () => {
    const { client } = setup();
    using _ = client;
    const updates: SessionUpdate[] = [];
    client.onUpdate(({ update }) => {
      if (update.sessionUpdate === "usage_update") updates.push(update);
    });
    await client.initialize();
    const session = await client.newSession({});
    await new Promise((r) => setTimeout(r, 20));
    // No usage yet: a model switch sends nothing.
    await client.setConfigOption(session.sessionId, "model", "other/unsized");
    expect(updates).toHaveLength(0);
    await client.setConfigOption(session.sessionId, "model", MODEL.id);
    await client.prompt(session.sessionId, "hi");
    expect(updates.at(-1)).toMatchObject({ used: 87, size: 131072 });
    await client.setConfigOption(session.sessionId, "model", "other/unsized");
    expect(updates.at(-1)).toEqual({
      sessionUpdate: "usage_update",
      used: 87,
      size: null,
      cost: { amount: 0.000002214, currency: "USD" },
      // The call ran on the sized model: the total keeps it under that model.
      cumulativeUsage: total(1),
    });
  });
});

describe("applyUsageUpdate (usage_update is a patch)", () => {
  const cost = { amount: 1.5, currency: "USD" };

  test("a full update replaces; omitted fields keep the last value", () => {
    const first = applyUsageUpdate(null, { used: 10, size: 100 });
    expect(first).toEqual({ used: 10, size: 100, cost: null });
    expect(applyUsageUpdate(first, { used: 20 })).toEqual({ used: 20, size: 100, cost: null });
    expect(applyUsageUpdate(first, { cost })).toEqual({ used: 10, size: 100, cost });
    expect(applyUsageUpdate(first, {})).toEqual(first);
  });

  test("cumulativeUsage is a patch field: a value replaces the last as a whole", () => {
    const total = { totalTokens: 100, inputTokens: 80, models: [{ model: "m", usage: { totalTokens: 100 } }] };
    // On its own, without `used` and `size` (ACP v2).
    const first = applyUsageUpdate(null, { cumulativeUsage: total });
    expect(first).toEqual({ used: null, size: null, cost: null, cumulativeUsage: total });
    expect(applyUsageUpdate(first, { used: 5 })?.cumulativeUsage).toEqual(total);
    // Not merged with the last one: the new value has no split by model.
    expect(applyUsageUpdate(first, { cumulativeUsage: { totalTokens: 150 } })?.cumulativeUsage).toEqual({
      totalTokens: 150,
    });
    expect(applyUsageUpdate(first, { used: 5, cumulativeUsage: null })).toEqual({
      used: 5,
      size: null,
      cost: null,
    });
    expect(applyUsageUpdate(first, { cumulativeUsage: null })).toBeNull();
  });

  test("addUsage sums the counts that were reported", () => {
    const a = addUsage(null, { totalTokens: 10, inputTokens: 7, outputTokens: 3, cachedReadTokens: 2 });
    expect(a).toEqual({ totalTokens: 10, inputTokens: 7, outputTokens: 3, cachedReadTokens: 2 });
    // Only the total is required; `null` is "not reported" like an omitted count.
    const b = addUsage(a, { totalTokens: 5, outputTokens: null, thoughtTokens: 1 });
    expect(b).toEqual({ totalTokens: 15, inputTokens: 7, outputTokens: 3, cachedReadTokens: 2, thoughtTokens: 1 });
    expect(addUsage(null, { totalTokens: 4, _meta: { a: 1 } })).toEqual({ totalTokens: 4 });
  });

  test("null clears a value; clearing everything gives null", () => {
    const state = applyUsageUpdate(null, { used: 10, size: 100, cost });
    expect(applyUsageUpdate(state, { size: null })).toEqual({ used: 10, size: null, cost });
    expect(applyUsageUpdate(state, { used: null, size: null, cost: null })).toBeNull();
    // A patch without values before the first update leaves nothing.
    expect(applyUsageUpdate(null, { size: null })).toBeNull();
  });

  test("_meta patches by top-level key; null removes a key, `_meta: null` clears it", () => {
    const state = applyUsageUpdate(null, { used: 1, _meta: { a: 1, b: { x: 1 } } });
    expect(state?._meta).toEqual({ a: 1, b: { x: 1 } });
    // Nested objects are replaced, not merged.
    const patched = applyUsageUpdate(state, { _meta: { a: null, b: { y: 2 }, c: 3 } });
    expect(patched?._meta).toEqual({ b: { y: 2 }, c: 3 });
    expect(patched?.used).toBe(1);
    expect(applyUsageUpdate(patched, { used: 2 })?._meta).toEqual({ b: { y: 2 }, c: 3 });
    expect(applyUsageUpdate(patched, { _meta: null })).toEqual({ used: 1, size: null, cost: null });
    expect(applyUsageUpdate(patched, { _meta: { b: null, c: null } })).not.toHaveProperty("_meta");
  });
});

test("AcpSessionStore keeps the last usage_update as `context`", async () => {
  const fetch: FetchLike = async () =>
    new Response(
      [
        { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 600, completion_tokens: 40, total_tokens: 640, cost: 0.0125 } },
      ]
        .map((c) => `data: ${JSON.stringify(c)}\n\n`)
        .join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  using store = new AcpSessionStore({
    createTransport: () =>
      createByokTransport({
        apiKey: "k",
        model: "m",
        // A curated list can carry the context window too (no discovery needed).
        availableModels: [{ id: "m", contextLength: 8000 }],
        fetch,
      }),
  });
  expect(store.getSnapshot().context).toBeNull();
  await store.send("hi");
  const call = { inputTokens: 600, outputTokens: 40, totalTokens: 640 };
  expect(store.getSnapshot().context).toEqual({
    used: 640,
    size: 8000,
    cost: { amount: 0.0125, currency: "USD" },
    cumulativeUsage: { ...call, models: [{ model: "m", usage: call }] },
  });
  // The turn's usage comes from its `token_usage` update.
  expect(store.getSnapshot().usage).toEqual(call);
  expect(store.getSnapshot().messages.at(-1)?.usage).toEqual(call);
});

test("AcpSessionStore folds usage_update patches: a model without a known window clears `size`", async () => {
  const fetch: FetchLike = async () =>
    new Response(
      [
        { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 600, completion_tokens: 40, total_tokens: 640, cost: 0.0125 } },
      ]
        .map((c) => `data: ${JSON.stringify(c)}\n\n`)
        .join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  using store = new AcpSessionStore({
    createTransport: () =>
      createByokTransport({
        apiKey: "k",
        model: "m",
        discoverModels: false,
        availableModels: [{ id: "m", contextLength: 8000 }, { id: "n" }],
        fetch,
      }),
  });
  await store.send("hi");
  const state = { used: 640, cost: { amount: 0.0125, currency: "USD" } };
  expect(store.getSnapshot().context).toMatchObject({ ...state, size: 8000 });
  await store.setModel("n");
  expect(store.getSnapshot().context).toMatchObject({ ...state, size: null });
  await store.setModel("m");
  expect(store.getSnapshot().context?.size).toBe(8000);
});

test("OpenAI models that call tools only with reasoning off get it switched off, when there are tools", async () => {
  const effort = async (model: string, baseUrl: string, tools = true) => {
    let body: Record<string, unknown> = {};
    using client = new AcpClient(
      createByokTransport({
        apiKey: "k",
        baseUrl,
        model,
        discoverModels: false,
        tools: tools ? [{ name: "look", execute: async () => "seen" }] : [],
        fetch: async (_url, init) => {
          body = JSON.parse(String(init?.body));
          return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
            headers: { "content-type": "application/json" },
          });
        },
      }),
    );
    await client.initialize();
    await client.prompt((await client.newSession()).sessionId, "hi");
    return body.reasoning_effort;
  };
  const openAi = "https://api.openai.com/v1";
  expect(await effort("gpt-6-luna", openAi)).toBe("none");
  expect(await effort("gpt-6-luna", openAi, false)).toBeUndefined();
  expect(await effort("gpt-6.2-sol", openAi)).toBeUndefined(); // refuses "none"
  expect(await effort("gpt-4.1", openAi)).toBeUndefined(); // does not know the parameter
  expect(await effort("gpt-6-luna", "https://gateway.example/v1")).toBeUndefined();
});
