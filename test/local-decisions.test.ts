import { describe, expect, test } from "bun:test";
import { AcpClient, AcpError, REQUEST_CANCELLED, createByokTransport, type FetchLike } from "../src/index.js";
import {
  ACCEPTED_LOCAL_QUESTION_TYPES,
  DEFAULT_LOCAL_DECISION_MODEL,
  LOCAL_DECISION_MODELS,
  attachLocalDecisionWorker,
  createLocalDecisionProvider,
  createWorkerDecisionProvider,
  type DecisionWorkerLike,
  type DecisionWorkerScopeLike,
  type LocalDecisionProgress,
  type OnnxRuntimeModuleLike,
  type OnnxSessionLike,
  type OnnxTensorLike,
  type TransformersModuleLike,
  type TransformersRawImageLike,
} from "../src/local-decisions.js";
import {
  buildDecisionAnswer,
  escapeSpecial,
  extractRequestMedia,
  normalizeLocalQuestions,
  omniEncode,
  pyDumps,
  readoutIds3b,
  render3b,
  resolveLocalModelId,
  softmax,
  temperatureKey,
  type LocalTokenizerLike,
} from "../src/local-decisions-prompt.js";
import { preprocessVision, visionLayout } from "../src/local-decisions-vision.js";

/** Tiny deterministic whitespace/token tokenizer for unit tests. */
function makeMockTokenizer() {
  const vocab = new Map<string, number>([
    ["<|startoftext|>", 1],
    ["<|reserved_7|>", 7],
    ["<|reserved_8|>", 8],
    ["<|reserved_9|>", 9],
    ["<|reserved_10|>", 10],
    ["<|reserved_11|>", 11],
    ["<|mask|>", 12],
    ["yes", 20],
    ["Yes", 21],
    ["YES", 22],
    ["no", 23],
    ["No", 24],
    ["NO", 25],
    ["A", 30],
    [" A", 31],
    ["B", 32],
    [" B", 33],
    ["C", 34],
    [" C", 35],
    ["0", 40],
    ["1", 41],
    ["2", 42],
    ["3", 43],
  ]);
  let nextId = 100;
  const encode = (text: string): number[] => {
    const exact = vocab.get(text);
    if (exact !== undefined) return [exact];
    const parts = text.match(/<\|[A-Za-z0-9_]+\|>|\S+/g) ?? [];
    return parts.map((p) => {
      let id = vocab.get(p);
      if (id === undefined) {
        id = nextId++;
        vocab.set(p, id);
      }
      return id;
    });
  };
  const fn = Object.assign(
    (text: string) => {
      const ids = encode(text);
      return { input_ids: { data: BigInt64Array.from(ids, BigInt), dims: [1, ids.length] } };
    },
    { encode, bos_token_id: 1 },
  );
  return fn;
}

const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected rejection");
    },
    (err: unknown) => err as Error & { code?: number; data?: unknown },
  );

describe("local decision prompt & validation", () => {
  test("pyDumps matches Python json.dumps separators", () => {
    expect(pyDumps({ a: 1, b: [true, null, "hi"] })).toBe('{"a": 1, "b": [true, null, "hi"]}');
    expect(escapeSpecial("hello <|reserved_7|> world")).toBe("hello <¦reserved_7¦> world");
  });

  test("resolves model aliases and rejects unknown models", () => {
    expect(resolveLocalModelId(undefined)).toBe(DEFAULT_LOCAL_DECISION_MODEL);
    expect(resolveLocalModelId("d1-omni-600m")).toBe("d1-omni-600m");
    expect(resolveLocalModelId("onnx-community/d1-omni-600M-ONNX")).toBe("d1-omni-600m");
    expect(resolveLocalModelId("LiquidAI/d1-3B")).toBe("d1-3b");
    expect(() => resolveLocalModelId("openai/gpt-6-luna")).toThrow(/Unknown local decision model/);
  });

  test("rejects unsupported question types with -32400 and accepted_question_types", () => {
    for (const bad of [
      { type: "multi_choice", criteria: { a: "A", b: "B" } },
      { type: "box", instructions: "Find the logo" },
      { type: "extract_number", instructions: "Total" },
    ] as const) {
      let caught: (Error & { code?: number; data?: unknown }) | null = null;
      try {
        normalizeLocalQuestions({ q: bad }, "d1-omni-600m");
      } catch (err) {
        caught = err as Error & { code?: number; data?: unknown };
      }
      expect(caught?.code).toBe(-32400);
      expect(caught?.data).toEqual({ accepted_question_types: [...ACCEPTED_LOCAL_QUESTION_TYPES] });
    }
  });

  test("normalizes predicate as noul and validates score limits on d1-3b", () => {
    const normalized = normalizeLocalQuestions(
      {
        p: { type: "predicate", instructions: "Is urgent?", criteria: { true: "yes", false: "no" } },
        c: { type: "choice", criteria: { a: "Alpha", b: null } },
        s: { type: "score", criteria: ["low", "high"] },
      },
      "d1-omni-600m",
    );
    expect(normalized.map((q) => q.type)).toEqual(["noul", "choice", "score"]);
    expect(normalized[1]!.instructions).toBe("");

    expect(() =>
      normalizeLocalQuestions(
        { s: { type: "score", criteria: Array.from({ length: 11 }, (_, i) => `l${i}`) } },
        "d1-3b",
      ),
    ).toThrow(/at most 10/);
  });

  test("omniEncode places <|mask|> markers and detects truncation", () => {
    const tok: LocalTokenizerLike = makeMockTokenizer();
    const [q] = normalizeLocalQuestions(
      {
        team: {
          type: "choice",
          instructions: "Which team?",
          criteria: { billing: "Charges", tech: "Bugs" },
        },
      },
      "d1-omni-600m",
    );
    const short = omniEncode(tok, "refund request", q!, 128);
    expect(short.truncated).toBe(false);
    expect(short.markers).toHaveLength(2);
    for (const pos of short.markers) expect(short.ids[pos]).toBe(12); // <|mask|>
    expect(temperatureKey(q!)).toBe("choice:2");

    const hugeState = Array.from({ length: 200 }, (_, i) => `w${i}`).join(" ");
    const cut = omniEncode(tok, hugeState, q!, 80);
    expect(cut.truncated).toBe(true);
    expect(cut.ids.length).toBeLessThanOrEqual(80);
  });

  test("render3b and readoutIds3b format chat prompts and option token groups", () => {
    const tok = makeMockTokenizer();
    const [noulQ, choiceQ, scoreQ] = normalizeLocalQuestions(
      {
        n: { type: "noul", instructions: "Is it a cat?" },
        c: { type: "choice", instructions: "Color?", criteria: { red: "Red", blue: "Blue" } },
        s: { type: "score", instructions: "Quality", criteria: ["bad", "ok", "good"] },
      },
      "d1-3b",
    );
    const prompt = render3b(tok, "A photo with <image> and <|im_end|>", noulQ!, "<image>");
    expect(prompt).toContain("<|startoftext|><|im_start|>user\n<image>A photo with <¦image¦> and <¦im_end¦>");
    expect(prompt.match(/<image>/g)?.length).toBe(1);
    expect(prompt).toContain("Reply with yes or no only.<|im_end|>\n<|im_start|>assistant\n");
    expect(readoutIds3b(tok, noulQ!)).toEqual([
      [20, 21, 22],
      [23, 24, 25],
    ]);
    expect(readoutIds3b(tok, choiceQ!)).toEqual([
      [30, 31],
      [32, 33],
    ]);
    expect(readoutIds3b(tok, scoreQ!)).toEqual([[40], [41], [42]]);

    const ans = buildDecisionAnswer(scoreQ!, softmax([0, 0, 10]));
    expect(ans.type).toBe("score");
    if (ans.type === "score") {
      expect(ans.score).toBeGreaterThan(1.99);
      expect(ans.legend).toEqual({ "0": "bad", "1": "ok", "2": "good" });
    }
  });
});

describe("d1-omni vision preprocessing", () => {
  test("computes thumbnail-only layout for small images and tiled grid for large images", () => {
    const small = visionLayout(320, 240);
    expect(small.tiled).toBe(false);
    expect(small.grid).toEqual([1, 1]);
    expect(small.thumbnail[0] % 32).toBe(0);
    expect(small.thumbnail[1] % 32).toBe(0);

    const large = visionLayout(1600, 900);
    expect(large.tiled).toBe(true);
    expect(large.grid[0] * large.grid[1]).toBeGreaterThanOrEqual(2);

    // 528 / 32 = 16.5: Python round-half-to-even gives 16 (512), so 1024*512 == maximum*2 -> NOT tiled.
    const halfStep = visionLayout(1024, 528);
    expect(halfStep.tiled).toBe(false);
    expect(halfStep.grid).toEqual([1, 1]);
  });

  test("preprocessVision normalizes RGB to [-1, 1] and fills masks/shapes", () => {
    const w = 64;
    const h = 64;
    const rgb = new Uint8ClampedArray(w * h * 3).fill(255); // pure white -> +1.0
    const out = preprocessVision(rgb, w, h);
    expect(out.n).toBe(1);
    expect(out.pixels.length).toBe(1024 * 768);
    expect(out.mask.length).toBe(1024);
    expect(out.shapes).toEqual(new BigInt64Array([16n, 16n])); // min 64*1024 -> 256x256 -> 16x16 patches
    expect(out.prefix).toBe(64);
    expect(out.mask[0]).toBe(1n);
    expect(out.mask[256]).toBe(0n);
    expect(out.pixels[0]).toBeCloseTo(1, 5);
  });
});

/** Builds mock ONNX Runtime + Transformers.js modules + fetch for `d1-omni-600m` & `d1-3b`. */
function makeMockRuntime(opts?: { omniLogits?: number[][]; d13bScores?: Record<number, number>; delayMs?: number }) {
  const tok = makeMockTokenizer();
  const createdSessions: { path: string; device: string; released: boolean }[] = [];
  const decisionFeeds: Record<string, OnnxTensorLike>[] = [];
  const visionFeeds: Record<string, OnnxTensorLike>[] = [];
  const fetchedUrls: string[] = [];
  let model3bDisposed = false;
  let resizedTo: [number, number] | null = null;
  let disposedTensorCount = 0;
  let activeRuns = 0;
  let maxConcurrentRuns = 0;
  const seen3bPrompts: string[] = [];

  class MockTensor implements OnnxTensorLike {
    disposed = false;
    constructor(
      public readonly type: string,
      public readonly data: Float32Array | BigInt64Array | Int32Array | number[],
      public readonly dims: readonly number[],
    ) {}
    dispose() {
      if (!this.disposed) {
        this.disposed = true;
        disposedTensorCount++;
      }
    }
  }

  const ort: OnnxRuntimeModuleLike = {
    env: { logLevel: "warning", wasm: {} },
    Tensor: MockTensor,
    InferenceSession: {
      async create(_graph, options) {
        const path = options?.externalData?.[0]?.path ?? "unknown";
        const device = options?.executionProviders?.[0] ?? "wasm";
        const record = { path, device, released: false };
        createdSessions.push(record);
        const session: OnnxSessionLike = {
          async run(feeds): Promise<Record<string, OnnxTensorLike>> {
            activeRuns++;
            if (activeRuns > maxConcurrentRuns) maxConcurrentRuns = activeRuns;
            try {
              if (opts?.delayMs) await Bun.sleep(opts.delayMs);
              if (record.released) throw new Error(`Session ${path} used after release`);
              if (path.startsWith("embed_tokens")) {
                const len = feeds.input_ids!.dims[1]!;
                return { inputs_embeds: new MockTensor("float32", new Float32Array(len * 4).fill(0.5), [1, len, 4]) };
              }
              if (path.startsWith("vision_encoder")) {
                visionFeeds.push(feeds);
                const prefix = 8;
                return {
                  image_features: new MockTensor("float32", new Float32Array(prefix * 4).fill(0.25), [prefix, 4]),
                };
              }
              // decision graph
              decisionFeeds.push(feeds);
              const B = feeds.qtype!.dims[0]!;
              const K = feeds.marker_pos!.dims[1]!;
              const flat = new Float32Array(B * K);
              const rows = opts?.omniLogits ?? [
                [-2, 4], // noul: [false, true] -> p(true) high
                [5, 0], // choice: option 0 high
              ];
              for (let b = 0; b < B; b++) {
                const row = rows[b] ?? [0, 0];
                for (let k = 0; k < row.length; k++) flat[b * K + k] = row[k]!;
              }
              return { logits: new MockTensor("float32", flat, [B, K]) };
            } finally {
              activeRuns--;
            }
          },
          async release() {
            if (activeRuns > 0) throw new Error(`Session ${path} released while running`);
            record.released = true;
          },
        };
        return session;
      },
    },
  };

  const tf: TransformersModuleLike = {
    env: { allowLocalModels: true },
    AutoTokenizer: {
      async from_pretrained(_repo, o) {
        const cb = (o as { progress_callback?: (p: unknown) => void } | undefined)?.progress_callback;
        cb?.({ status: "progress", file: "tokenizer.json", loaded: 50, total: 100 });
        return tok;
      },
    },
    AutoProcessor: {
      async from_pretrained() {
        return Object.assign(
          async (_img: unknown, prompt: string) => {
            seen3bPrompts.push(prompt);
            const ids = tok.encode(prompt);
            return { input_ids: { data: BigInt64Array.from(ids, BigInt), dims: [1, ids.length] }, pixel_values: {} };
          },
          { tokenizer: tok },
        );
      },
    },
    AutoModelForImageTextToText: {
      async from_pretrained(_repo, o) {
        const cb = (o as { progress_callback?: (p: unknown) => void } | undefined)?.progress_callback;
        cb?.({ status: "progress", file: "decoder.onnx_data", loaded: 100, total: 200 });
        return Object.assign(
          async (inputs: Record<string, unknown>) => {
            if (opts?.delayMs) await Bun.sleep(opts.delayMs);
            if (!("pixel_values" in inputs)) {
              seen3bPrompts.push("(text-only)");
            }
            const V = 60;
            const T = 1;
            const data = new Float32Array(T * V).fill(-10);
            const scores = opts?.d13bScores ?? { 21: 4, 23: -2, 30: 5, 32: -1, 40: -2, 41: 0, 42: 6 };
            for (const [id, v] of Object.entries(scores)) data[Number(id)] = v;
            return {
              logits: new MockTensor("float32", data, [1, T, V]),
              past_key_values: {
                "present.0.key": new MockTensor("float32", new Float32Array(4), [1, 4]),
              },
            };
          },
          {
            async dispose() {
              model3bDisposed = true;
            },
          },
        );
      },
    },
    RawImage: {
      async fromBlob() {
        const makeImg = (width: number, height: number): TransformersRawImageLike => ({
          width,
          height,
          rgb() {
            return makeImg(width, height);
          },
          async resize(nw, nh) {
            resizedTo = [nw, nh];
            return makeImg(nw, nh);
          },
        });
        return makeImg(2048, 1024); // > 1024*1024 so cap_pixels triggers resize
      },
    },
  };

  const fetch: FetchLike = async (url) => {
    const s = String(url);
    fetchedUrls.push(s);
    if (s.endsWith("/config.json")) {
      return Response.json({
        max_length: 16384,
        image_text_length: 896,
        temperatures: { "noul:2": 2.0, "choice:2": 1.0 },
      });
    }
    const bytes = new Uint8Array([1, 2, 3, 4]);
    return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
  };

  const decodeImage = async () => ({
    rgb: new Uint8ClampedArray(64 * 64 * 3).fill(128),
    width: 64,
    height: 64,
  });

  return {
    ort,
    tf,
    fetch,
    decodeImage,
    createdSessions,
    decisionFeeds,
    visionFeeds,
    fetchedUrls,
    seen3bPrompts,
    get resizedTo() {
      return resizedTo;
    },
    get model3bDisposed() {
      return model3bDisposed;
    },
    get disposedTensorCount() {
      return disposedTensorCount;
    },
    get maxConcurrentRuns() {
      return maxConcurrentRuns;
    },
  };
}

describe("createLocalDecisionProvider", () => {
  test("runs d1-omni-600m batched text decisions with calibration, progress, and lazy vision", async () => {
    const mock = makeMockRuntime({
      omniLogits: [
        [-2, 4],
        [5, 0],
      ],
    });
    const progress: LocalDecisionProgress[] = [];
    const provider = createLocalDecisionProvider({
      device: "wasm",
      cacheName: false,
      onProgress: (p) => progress.push(p),
      fetch: mock.fetch,
      decodeImage: mock.decodeImage,
      loadOnnxRuntime: async () => mock.ort,
      loadTransformers: async () => mock.tf,
    });

    const models = await provider.models();
    expect(models.map((m) => m.id)).toEqual(LOCAL_DECISION_MODELS.map((m) => m.id));

    const res = await provider.decide({
      state: "I was charged twice, please refund.",
      questions: {
        refund: { type: "noul", instructions: "Asking for refund?" },
        team: { type: "choice", instructions: "Team?", criteria: { billing: "Bills", tech: "Tech" } },
      },
    });
    expect(res.model).toBe("d1-omni-600m");
    expect(res.provider).toBe("local-wasm");
    expect(res.usage?.passes).toBe(1);
    expect(res.usage?.output_tokens).toBe(0);
    // Temperature 2.0 on noul:2 -> logits [-2/2, 4/2] = [-1, 2], reversed to [2, -1] -> exp(3)/(exp(3)+1)
    const expectedNoul = Math.exp(3) / (Math.exp(3) + 1);
    expect(res.answers.refund.type).toBe("noul");
    if (res.answers.refund.type === "noul") expect(res.answers.refund.noul).toBeCloseTo(expectedNoul, 5);
    expect(res.answers.team.type).toBe("choice");
    if (res.answers.team.type === "choice") expect(res.answers.team.choice).toBe("billing");

    // Vision encoder was NOT loaded for a text-only request
    expect(mock.createdSessions.map((s) => s.path)).toEqual([
      "embed_tokens_quantized.onnx_data",
      "decision_quantized.onnx_data",
    ]);
    expect(progress.length).toBeGreaterThan(0);

    // Now send an image via `assets` -> vision encoder loads lazily and disables temperature calibration
    const imgRes = await provider.decide({
      state: "Receipt scan",
      assets: { scan: { type: "image", format: "png", data_base64: btoa("fake-png") } },
      questions: {
        refund: { type: "noul", instructions: "Is it a receipt?" },
      },
    });
    expect(mock.createdSessions.map((s) => s.path)).toContain("vision_encoder_fp16.onnx_data");
    expect(mock.visionFeeds).toHaveLength(1);
    expect(imgRes.usage?.image_tokens).toBe(8);
    // Without temperature calibration: [-2, 4] -> reversed -> exp(6)/(exp(6)+1)
    const uncalibrated = Math.exp(6) / (Math.exp(6) + 1);
    if (imgRes.answers.refund.type === "noul") expect(imgRes.answers.refund.noul).toBeCloseTo(uncalibrated, 5);

    // Also accepts image_url inside multimodal `state`
    const urlRes = await provider.decide({
      state: [
        { type: "text", text: "Check this photo" },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${btoa("fake-jpg")}` } },
      ],
      questions: { ok: { type: "noul", instructions: "Clear photo?" } },
    });
    expect(mock.visionFeeds).toHaveLength(2);
    expect(urlRes.usage?.image_tokens).toBe(8);

    // OpenRouter takes plain strings beside a picture: it is one here too, not a long text
    const url = `data:image/jpeg;base64,${btoa("fake-jpg")}`;
    const media = await extractRequestMedia({
      state: ["Check this photo", { order: 7 }, { type: "image_url", image_url: { url } }],
      questions: {},
    });
    expect(media.images).toHaveLength(1);
    expect(media.textState).toBe('Check this photo\n{"order": 7}');

    // Rejects PDFs and >1 image on d1-omni-600m
    expect(
      (
        await errorOf(
          provider.decide({
            assets: { doc: { type: "document", format: "pdf", data_base64: btoa("%PDF") } },
            questions: { q: { type: "noul", instructions: "Is signed?" } },
          }),
        )
      ).code,
    ).toBe(-32400);
    expect(
      (
        await errorOf(
          provider.decide({
            assets: {
              a: { format: "png", data_base64: btoa("1") },
              b: { format: "png", data_base64: btoa("2") },
            },
            questions: { q: { type: "noul", instructions: "Same?" } },
          }),
        )
      ).code,
    ).toBe(-32602);

    await provider.dispose();
    expect(mock.createdSessions.every((s) => s.released)).toBe(true);
  });

  test("supports dtype q4 for d1-omni-600m", async () => {
    const mock = makeMockRuntime();
    const provider = createLocalDecisionProvider({
      dtype: "q4",
      device: "webgpu",
      cacheName: false,
      fetch: mock.fetch,
      loadOnnxRuntime: async () => mock.ort,
      loadTransformers: async () => mock.tf,
    });
    const info = await provider.preload("d1-omni-600m");
    expect(info).toEqual({ model: "d1-omni-600m", device: "webgpu" });
    expect(mock.createdSessions.map((s) => s.path)).toEqual([
      "embed_tokens_quantized.onnx_data",
      "decision_q4.onnx_data",
    ]);
    await provider.dispose();
  });

  test("runs d1-3b with text, image pixel capping, and logit readout", async () => {
    const mock = makeMockRuntime();
    const provider = createLocalDecisionProvider({
      model: "d1-3b",
      device: "webgpu",
      fetch: mock.fetch,
      loadTransformers: async () => mock.tf,
    });

    const res = await provider.decide({
      state: "Photo of a cat",
      assets: { cat: { format: "png", data_base64: btoa("cat-img") } },
      questions: {
        isCat: { type: "noul", instructions: "Is there a cat?" },
        color: { type: "choice", instructions: "Color?", criteria: { orange: "Orange", black: "Black" } },
        cute: { type: "score", instructions: "Cuteness", criteria: ["low", "mid", "high"] },
      },
    });
    expect(res.model).toBe("d1-3b");
    expect(res.provider).toBe("local-webgpu");
    expect(res.usage?.passes).toBe(3);
    expect(mock.resizedTo).not.toBeNull();
    expect(mock.resizedTo![0] * mock.resizedTo![1]).toBeLessThanOrEqual(1024 * 1024);
    expect(mock.seen3bPrompts[0]).toContain("<image>");
    if (res.answers.isCat.type === "noul") expect(res.answers.isCat.noul).toBeGreaterThan(0.99);
    if (res.answers.color.type === "choice") expect(res.answers.color.choice).toBe("orange");
    if (res.answers.cute.type === "score") expect(res.answers.cute.score).toBeGreaterThan(1.9);
    // All logits and past_key_values GPU tensors are disposed after each pass
    expect(mock.disposedTensorCount).toBeGreaterThanOrEqual(6);

    await provider.dispose();
    expect(mock.model3bDisposed).toBe(true);
  });

  test("blocks remote image_url by default (SSRF protection) and allows when opted in", async () => {
    const mock = makeMockRuntime();
    const seenUrls: string[] = [];
    const guardedFetch: FetchLike = async (url, init) => {
      seenUrls.push(String(url));
      if (String(url) === "https://example.com/pic.png") {
        return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
      }
      return mock.fetch(url, init);
    };
    const safe = createLocalDecisionProvider({
      device: "wasm",
      cacheName: false,
      fetch: guardedFetch,
      decodeImage: mock.decodeImage,
      loadOnnxRuntime: async () => mock.ort,
      loadTransformers: async () => mock.tf,
    });
    const blocked = await errorOf(
      safe.decide({
        state: [{ type: "image_url", image_url: { url: "http://127.0.0.1:8080/internal" } }],
        questions: { q: { type: "noul", instructions: "ok?" } },
      }),
    );
    expect(blocked.code).toBe(-32400);
    expect(seenUrls).not.toContain("http://127.0.0.1:8080/internal");
    await safe.dispose();

    const optIn = createLocalDecisionProvider({
      device: "wasm",
      cacheName: false,
      allowRemoteImages: true,
      fetch: guardedFetch,
      decodeImage: mock.decodeImage,
      loadOnnxRuntime: async () => mock.ort,
      loadTransformers: async () => mock.tf,
    });
    await optIn.decide({
      state: [{ type: "image_url", image_url: { url: "https://example.com/pic.png" } }],
      questions: { q: { type: "noul", instructions: "ok?" } },
    });
    expect(seenUrls).toContain("https://example.com/pic.png");
    await optIn.dispose();
  });

  test("failed init clears cached promise for retry and releases partial embed session", async () => {
    const mock = makeMockRuntime();
    let failDecision = true;
    const flakyOrt: OnnxRuntimeModuleLike = {
      ...mock.ort,
      InferenceSession: {
        async create(graph, options) {
          if (failDecision && options?.externalData?.[0]?.path.startsWith("decision_")) {
            failDecision = false;
            throw new Error("transient download error");
          }
          return mock.ort.InferenceSession.create(graph, options);
        },
      },
    };
    const provider = createLocalDecisionProvider({
      device: "wasm",
      cacheName: false,
      fetch: mock.fetch,
      loadOnnxRuntime: async () => flakyOrt,
      loadTransformers: async () => mock.tf,
    });
    await expect(provider.preload()).rejects.toThrow("transient download error");
    // The embed session created before decision failed must have been released
    expect(mock.createdSessions).toHaveLength(1);
    expect(mock.createdSessions[0]!.released).toBe(true);
    // Retrying succeeds cleanly
    const res = await provider.decide({ state: "hi", questions: { q: { type: "noul", instructions: "hi?" } } });
    expect(res.model).toBe("d1-omni-600m");
    await provider.dispose();
  });

  test("aborting an in-flight call keeps queue serialized and lets dispose wait safely", async () => {
    const mock = makeMockRuntime({ delayMs: 30 });
    const provider = createLocalDecisionProvider({
      device: "wasm",
      cacheName: false,
      fetch: mock.fetch,
      loadOnnxRuntime: async () => mock.ort,
      loadTransformers: async () => mock.tf,
    });
    await provider.preload();

    const c1 = new AbortController();
    const first = errorOf(
      provider.decide({ state: "a", questions: { q: { type: "noul", instructions: "a?" } } }, { signal: c1.signal }),
    );
    const second = provider.decide({ state: "b", questions: { q: { type: "noul", instructions: "b?" } } });
    await Bun.sleep(5);
    c1.abort();
    expect((await first).code).toBe(REQUEST_CANCELLED);
    expect((await second).model).toBe("d1-omni-600m");
    // Never overlapped two ONNX session.run calls
    expect(mock.maxConcurrentRuns).toBe(1);

    // Aborting during a run and immediately calling dispose() waits for session.run() before release()
    const c3 = new AbortController();
    const third = errorOf(
      provider.decide({ state: "c", questions: { q: { type: "noul", instructions: "c?" } } }, { signal: c3.signal }),
    );
    await Bun.sleep(5);
    c3.abort();
    expect((await third).code).toBe(REQUEST_CANCELLED);
    await provider.dispose();
    expect(mock.createdSessions.every((s) => s.released)).toBe(true);
  });

  test("worker error terminates dead worker and factory respawns on retry; static worker fails fast", async () => {
    let spawned = 0;
    let terminated = 0;
    const makeStub = (shouldFail: boolean): DecisionWorkerLike => {
      spawned++;
      const msgListeners = new Set<(e: unknown) => void>();
      const errListeners = new Set<(e: unknown) => void>();
      return {
        postMessage(msg: unknown) {
          const req = msg as { id: number; type: string };
          queueMicrotask(() => {
            if (shouldFail) {
              for (const cb of errListeners) cb({ message: "module load failed" });
            } else if (req.type === "models") {
              for (const cb of msgListeners)
                cb({ data: { type: "result", id: req.id, result: LOCAL_DECISION_MODELS } });
            }
          });
        },
        addEventListener(type, cb) {
          if (type === "message") msgListeners.add(cb);
          else errListeners.add(cb);
        },
        removeEventListener(type, cb) {
          if (type === "message") msgListeners.delete(cb);
          else errListeners.delete(cb);
        },
        terminate() {
          terminated++;
        },
      };
    };

    // Factory respawns after crash
    let attempt = 0;
    const fromFactory = createWorkerDecisionProvider(() => makeStub(++attempt === 1));
    await expect(fromFactory.models()).rejects.toThrow("module load failed");
    expect(terminated).toBe(1);
    expect((await fromFactory.models()).map((m) => m.id)).toEqual(["d1-omni-600m", "d1-3b"]);
    expect(spawned).toBe(2);
    await fromFactory.dispose();

    // Static worker fails fast on subsequent calls instead of hanging
    const staticWorker = createWorkerDecisionProvider(makeStub(true));
    await expect(staticWorker.models()).rejects.toThrow("module load failed");
    await expect(staticWorker.models()).rejects.toThrow("module load failed");
    await staticWorker.dispose();
  });

  test("honors AbortSignal on queued and in-flight requests", async () => {
    const mock = makeMockRuntime({ delayMs: 25 });
    const provider = createLocalDecisionProvider({
      device: "wasm",
      cacheName: false,
      fetch: mock.fetch,
      loadOnnxRuntime: async () => mock.ort,
      loadTransformers: async () => mock.tf,
    });
    const controller = new AbortController();
    const first = provider.decide({ state: "a", questions: { q: { type: "noul", instructions: "a?" } } });
    const second = errorOf(
      provider.decide(
        { state: "b", questions: { q: { type: "noul", instructions: "b?" } } },
        { signal: controller.signal },
      ),
    );
    controller.abort();
    expect((await second).code).toBe(REQUEST_CANCELLED);
    expect((await first).model).toBe("d1-omni-600m");
    await provider.dispose();
  });

  test("worker bridge forwards decide, models, progress, errors, cancel, and dispose", async () => {
    const mock = makeMockRuntime();
    const mainListeners = new Set<(e: unknown) => void>();
    const workerListeners = new Set<(e: { data: unknown }) => void>();
    let terminated = false;

    const scope: DecisionWorkerScopeLike = {
      postMessage(data) {
        queueMicrotask(() => {
          for (const cb of mainListeners) cb({ data });
        });
      },
      addEventListener(_type, cb) {
        workerListeners.add(cb);
      },
      removeEventListener(_type, cb) {
        workerListeners.delete(cb);
      },
    };
    const workerStub: DecisionWorkerLike = {
      postMessage(data) {
        queueMicrotask(() => {
          for (const cb of workerListeners) cb({ data });
        });
      },
      addEventListener(type, cb) {
        if (type === "message") mainListeners.add(cb);
      },
      removeEventListener(type, cb) {
        if (type === "message") mainListeners.delete(cb);
      },
      terminate() {
        terminated = true;
      },
    };

    const detach = attachLocalDecisionWorker(scope, {
      device: "wasm",
      cacheName: false,
      fetch: mock.fetch,
      decodeImage: mock.decodeImage,
      loadOnnxRuntime: async () => mock.ort,
      loadTransformers: async () => mock.tf,
    });

    const progress: LocalDecisionProgress[] = [];
    const provider = createWorkerDecisionProvider(() => workerStub, {
      onProgress: (p) => progress.push(p),
    });

    expect((await provider.models()).map((m) => m.id)).toEqual(["d1-omni-600m", "d1-3b"]);
    const res = await provider.decide({
      state: "Refund me please",
      questions: { refund: { type: "noul", instructions: "Wants refund?" } },
    });
    expect(res.model).toBe("d1-omni-600m");
    expect(progress.length).toBeGreaterThan(0);

    // Unsupported question error preserves code & accepted_question_types across postMessage
    const bad = await errorOf(
      provider.decide({
        state: "x",
        questions: { m: { type: "multi_choice", criteria: { a: "A", b: "B" } } },
      }),
    );
    expect(bad.code).toBe(-32400);
    expect(bad.data).toEqual({ accepted_question_types: [...ACCEPTED_LOCAL_QUESTION_TYPES] });

    await provider.dispose();
    detach();
    expect(terminated).toBe(true);
  });

  test("mix-and-match: Anthropic BYOK agent paired with local WebGPU decision provider on AcpClient", async () => {
    const mock = makeMockRuntime();
    const decisions = createLocalDecisionProvider({
      device: "webgpu",
      cacheName: false,
      fetch: mock.fetch,
      loadOnnxRuntime: async () => mock.ort,
      loadTransformers: async () => mock.tf,
    });

    // Anthropic BYOK agent does NOT advertise OpenRouter decisions
    using client = new AcpClient(
      createByokTransport({
        provider: "anthropic",
        apiKey: "sk-ant-test",
        model: "claude-sonnet-5-6",
        discoverModels: false,
      }),
      { decisions },
    );
    expect(client.supportsDecisions).toBe(true);
    await client.initialize();
    const models = await client.decisionModels();
    expect(models.map((m) => m.id)).toEqual(["d1-omni-600m", "d1-3b"]);

    const res = await client.decide({
      state: "Double charge on my invoice",
      questions: { refund: { type: "noul", instructions: "Asks for refund?" } },
    });
    expect(res.model).toBe("d1-omni-600m");
    expect(res.provider).toBe("local-webgpu");

    // Switching off the client-level decision provider falls back to the agent (Anthropic has none)
    client.setDecisions(null);
    expect(client.supportsDecisions).toBe(false);
    expect((await errorOf(client.decide({ state: "x", questions: { q: { type: "noul" } } }))).code).toBe(-32601);
    expect((await errorOf(client.decisionModels())).code).toBe(-32601);

    // Client disposal never disposes the caller-owned decision provider
    client.setDecisions(decisions);
    client.dispose();
    expect((await errorOf(client.decide({ state: "x", questions: { q: { type: "noul" } } }))).code).toBe(-32000);
    expect(mock.createdSessions.every((s) => !s.released)).toBe(true);

    // Errors from provider surface as AcpError
    const reattached = new AcpClient(
      createByokTransport({ provider: "anthropic", apiKey: "k", model: "m", discoverModels: false }),
      { decisions },
    );
    const err = await errorOf(
      reattached.decide({ state: "x", questions: { q: { type: "box", instructions: "cat" } } }),
    );
    expect(err).toBeInstanceOf(AcpError);
    expect(err.code).toBe(-32400);
    reattached.dispose();
    await decisions.dispose();
  });
});
