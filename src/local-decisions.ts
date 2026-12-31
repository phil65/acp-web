/**
 * `acp-web/decisions/local` — in-browser WebGPU / WASM decision models implementing
 * `DecisionProvider`, running Liquid AI's open-weight `d1-omni-600M` and `d1-3B` ONNX models
 * locally without an API key (text & images).
 *
 * Plug into any `AcpClient`, `ByokAcpAgent`, `startAcpBridge`, or `mountAcpChat` via its
 * `decisions` option, independently of the chat agent transport — or call `decide()` directly.
 *
 * Uses `@huggingface/transformers` and `onnxruntime-web` as optional peer dependencies (loaded
 * lazily on first use). Keep root `acp-web` and `acp-web/byok` free of these imports.
 */
import type {
  DecisionModelInfo,
  DecisionProvider,
  DecisionQuestions,
  DecisionRequest,
  DecisionResponse,
  DecisionText,
} from "./decisions.js";
import {
  DEFAULT_LOCAL_DECISION_MODEL,
  LOCAL_DECISION_MODELS,
  LOCAL_DECISION_REPOS,
  OMNI_QTYPES,
  buildDecisionAnswer,
  extractRequestMedia,
  normalizeLocalQuestions,
  omniEncode,
  optionCount,
  readoutIds3b,
  render3b,
  resolveLocalModelId,
  softmax,
  temperatureKey,
  type LocalDecisionModelId,
  type LocalTokenizerLike,
  type NormalizedLocalQuestion,
} from "./local-decisions-prompt.js";
import { decodeImageToRgb, preprocessVision, type DecodedRgbImage } from "./local-decisions-vision.js";
import { REQUEST_CANCELLED, type FetchLike } from "./protocol.js";

export {
  ACCEPTED_LOCAL_QUESTION_TYPES,
  DEFAULT_LOCAL_DECISION_MODEL,
  LOCAL_DECISION_MODELS,
  LOCAL_DECISION_REPOS,
  type LocalDecisionModelId,
} from "./local-decisions-prompt.js";

export type LocalDecisionDevice = "webgpu" | "wasm" | "cpu";
export type LocalDecisionDtype = "q8" | "q4";

export interface LocalDecisionProgress {
  model: LocalDecisionModelId;
  stage: "tokenizer" | "text" | "vision" | "model";
  file: string;
  loaded: number;
  total: number;
  /** Fraction in `[0, 1]` when `total > 0`, otherwise `0`. */
  progress: number;
}

/** Minimal structural types for `@huggingface/transformers` (compatible with v4.3+ under strict TS). */
export interface TransformersTensorLike {
  data: unknown;
  dims: readonly number[];
  dispose?: () => void;
}

export interface TransformersTokenizerLike extends LocalTokenizerLike {
  (text: string, options?: { add_special_tokens?: boolean }): Record<string, unknown>;
}

export interface TransformersProcessorLike {
  tokenizer?: TransformersTokenizerLike;
  (
    image: unknown,
    text: string,
    options?: { add_special_tokens?: boolean },
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface TransformersRawImageLike {
  width: number;
  height: number;
  rgb(): TransformersRawImageLike;
  resize(
    width: number,
    height: number,
    options?: { resample?: 0 | 1 | 2 | 3 | 4 | 5 },
  ): Promise<TransformersRawImageLike> | TransformersRawImageLike;
}

export interface TransformersModelLike {
  (inputs: Record<string, unknown>): Promise<Record<string, unknown>>;
  dispose?: () => Promise<unknown> | unknown;
}

export interface TransformersModuleLike {
  env?: { allowLocalModels?: boolean; remoteHost?: string };
  AutoTokenizer: {
    from_pretrained(
      repo: string,
      options?: { progress_callback?: (info: unknown) => void },
    ): Promise<TransformersTokenizerLike>;
  };
  AutoProcessor?: {
    from_pretrained(
      repo: string,
      options?: { progress_callback?: (info: unknown) => void },
    ): Promise<TransformersProcessorLike>;
  };
  AutoModelForImageTextToText?: {
    from_pretrained(
      repo: string,
      options?: {
        device?: LocalDecisionDevice;
        dtype?: LocalDecisionDtype | Record<string, LocalDecisionDtype>;
        progress_callback?: (info: unknown) => void;
      },
    ): Promise<TransformersModelLike>;
  };
  RawImage?: {
    fromBlob(blob: Blob): Promise<TransformersRawImageLike>;
  };
}

/** Minimal structural types for `onnxruntime-web` (compatible with v1.21+ under strict TS). */
export interface OnnxTensorLike {
  data: unknown;
  dims: readonly number[];
  dispose?: () => void;
}

export interface OnnxSessionLike {
  run(feeds: Record<string, OnnxTensorLike>): Promise<Record<string, OnnxTensorLike>>;
  release?: () => Promise<unknown> | unknown;
}

export interface OnnxRuntimeModuleLike {
  env?: {
    logLevel?: "verbose" | "info" | "warning" | "error" | "fatal";
    wasm?: { wasmPaths?: unknown; numThreads?: number };
  };
  Tensor: {
    new (type: "float32", data: Float32Array, dims: readonly number[]): OnnxTensorLike;
    new (type: "int64", data: BigInt64Array, dims: readonly number[]): OnnxTensorLike;
  };
  InferenceSession: {
    create(
      model: Uint8Array,
      options?: {
        executionProviders?: readonly string[];
        graphOptimizationLevel?: "all";
        externalData?: readonly { path: string; data: Uint8Array }[];
      },
    ): Promise<OnnxSessionLike>;
  };
}

export interface LocalDecisionOptions {
  /** Default model when `request.model` is omitted. Default `"d1-omni-600m"`. */
  model?: LocalDecisionModelId;
  /** Execution device. `"auto"` (default) picks `"webgpu"` when a WebGPU adapter is available, else `"wasm"`. */
  device?: "auto" | LocalDecisionDevice;
  /**
   * Weight quantization. Default: `"q8"` for `d1-omni-600m` (~0.41 GB text, +0.19 GB vision on
   * first image) and `"q4"` for `d1-3b` (~2.2 GB). Pass `"q4"` for smaller `d1-omni-600m` (~0.24 GB
   * text) or `"q8"` for full-precision `d1-3b` (~3.8 GB).
   */
  dtype?: LocalDecisionDtype;
  /** Called while model weights and tokenizer files download. */
  onProgress?: (progress: LocalDecisionProgress) => void;
  /** Hugging Face host for model files. Default `"https://huggingface.co"`. */
  hfHost?: string;
  /** Cache Storage bucket name for `d1-omni-600m` ONNX files, or `false` to disable caching. Default `"acp-web-d1-v1"`. */
  cacheName?: string | false;
  /** Optional override for `ort.env.wasm.wasmPaths` (e.g. a CDN URL in non-bundled pages). */
  wasmPaths?: string;
  /**
   * Allow fetching non-`data:` `image_url` entries (`http:`, `https:`, `blob:`) from `state`.
   * Default `false`: only `data:image/` URLs and `assets` are accepted to prevent SSRF when mounted on a bridge.
   */
  allowRemoteImages?: boolean;
  /** Custom `fetch` for downloading ONNX files / remote `image_url`s (tests, proxies). */
  fetch?: FetchLike;
  /** Custom image-to-RGB decoder (defaults to `createImageBitmap` + `OffscreenCanvas` / `<canvas>`). */
  decodeImage?: (blob: Blob) => Promise<DecodedRgbImage>;
  /**
   * Custom loader for `@huggingface/transformers`. Defaults to dynamic `import("@huggingface/transformers")`.
   * In bundled apps, pass `() => import("@huggingface/transformers")` if your bundler needs a static import.
   */
  loadTransformers?: () => Promise<TransformersModuleLike>;
  /**
   * Custom loader for `onnxruntime-web` (needed by `d1-omni-600m`). Defaults to dynamic
   * `import("onnxruntime-web/webgpu")`, falling back to `import("onnxruntime-web")`.
   * In bundled apps, pass `() => import("onnxruntime-web/webgpu")`.
   */
  loadOnnxRuntime?: () => Promise<OnnxRuntimeModuleLike | { default: OnnxRuntimeModuleLike }>;
}

/** A local in-browser {@link DecisionProvider} with explicit `preload()` and `dispose()`. */
export interface LocalDecisionProvider extends DecisionProvider {
  /** Downloads and initializes the model ahead of the first `decide()` call. */
  preload(model?: LocalDecisionModelId): Promise<{ model: LocalDecisionModelId; device: LocalDecisionDevice }>;
  models(options?: { signal?: AbortSignal }): Promise<DecisionModelInfo[]>;
  dispose(): Promise<void>;
}

interface OmniConfig {
  max_length?: number;
  image_text_length?: number;
  temperatures?: Record<string, number>;
}

interface OmniState {
  device: LocalDecisionDevice;
  ort: OnnxRuntimeModuleLike;
  tok: TransformersTokenizerLike;
  config: OmniConfig;
  sessions: Partial<Record<"embed" | "decision" | "vision", OnnxSessionLike>>;
}

interface D13bState {
  device: LocalDecisionDevice;
  processor: TransformersProcessorLike;
  tok: TransformersTokenizerLike;
  model: TransformersModelLike;
  RawImage: NonNullable<TransformersModuleLike["RawImage"]>;
}

const YES_NO = { false: "no", true: "yes" } as const;
const DEFAULT_HF_HOST = "https://huggingface.co";
const DEFAULT_CACHE_NAME = "acp-web-d1-v1";
const D1_3B_MAX_PIXELS = 1024 * 1024;

function failure(code: number, message: string, data?: unknown): Error {
  return Object.assign(new Error(message), data === undefined ? { code } : { code, data });
}

function cancelled(): Error {
  return failure(REQUEST_CANCELLED, "Request withdrawn");
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function detectDevice(requested: "auto" | LocalDecisionDevice): Promise<LocalDecisionDevice> {
  if (requested !== "auto") return requested;
  const gpu = (globalThis as { navigator?: { gpu?: { requestAdapter?: () => Promise<unknown> } } }).navigator?.gpu;
  if (gpu && typeof gpu.requestAdapter === "function") {
    try {
      if (await gpu.requestAdapter()) return "webgpu";
    } catch {
      // fall back to wasm
    }
  }
  return "wasm";
}

async function defaultLoadTransformers(): Promise<TransformersModuleLike> {
  const spec = "@huggingface/transformers";
  try {
    return (await import(/* @vite-ignore */ spec)) as TransformersModuleLike;
  } catch (err) {
    throw failure(
      -32603,
      `Could not load "@huggingface/transformers". Install it (or pass loadTransformers in createLocalDecisionProvider): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function unwrapOnnxRuntime(mod: OnnxRuntimeModuleLike | { default: OnnxRuntimeModuleLike }): OnnxRuntimeModuleLike {
  return "Tensor" in mod && mod.Tensor ? mod : (mod as { default: OnnxRuntimeModuleLike }).default;
}

async function defaultLoadOnnxRuntime(): Promise<OnnxRuntimeModuleLike> {
  const webgpuSpec = "onnxruntime-web/webgpu";
  try {
    return unwrapOnnxRuntime((await import(/* @vite-ignore */ webgpuSpec)) as OnnxRuntimeModuleLike);
  } catch {
    const baseSpec = "onnxruntime-web";
    try {
      return unwrapOnnxRuntime((await import(/* @vite-ignore */ baseSpec)) as OnnxRuntimeModuleLike);
    } catch (err) {
      throw failure(
        -32603,
        `Could not load "onnxruntime-web". Install it (or pass loadOnnxRuntime in createLocalDecisionProvider): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

function makeProgress(
  model: LocalDecisionModelId,
  stage: LocalDecisionProgress["stage"],
  file: string,
  loaded: number,
  total: number,
): LocalDecisionProgress {
  const progress = total > 0 ? Math.min(1, Math.max(0, loaded / total)) : 0;
  return { model, stage, file, loaded, total, progress };
}

/** Releases WebGPU / ONNX tensors (including nested `past_key_values` / `present*` entries). */
function disposeTensors(value: unknown, seen = new Set<unknown>()): void {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (typeof (value as { dispose?: unknown }).dispose === "function") {
    try {
      (value as { dispose: () => void }).dispose();
    } catch {
      // ignore already-disposed tensors
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) disposeTensors(item, seen);
    return;
  }
  if (ArrayBuffer.isView(value)) return;
  for (const entry of Object.values(value as Record<string, unknown>)) {
    disposeTensors(entry, seen);
  }
}

/**
 * Creates a local in-browser {@link LocalDecisionProvider} backed by Liquid AI's `d1-omni-600M`
 * and/or `d1-3B` ONNX models running on WebGPU (with WASM fallback).
 */
export function createLocalDecisionProvider(options: LocalDecisionOptions = {}): LocalDecisionProvider {
  const defaultModel = options.model ?? DEFAULT_LOCAL_DECISION_MODEL;
  const hfHost = (options.hfHost ?? DEFAULT_HF_HOST).replace(/\/+$/, "");
  const cacheName = options.cacheName === undefined ? DEFAULT_CACHE_NAME : options.cacheName;
  const allowRemoteImages = options.allowRemoteImages ?? false;
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const decodeImage = options.decodeImage ?? decodeImageToRgb;
  const loadTransformers = options.loadTransformers ?? defaultLoadTransformers;
  const loadOnnxRuntime = options.loadOnnxRuntime ?? defaultLoadOnnxRuntime;

  let disposed = false;
  let omniReady: Promise<OmniState> | null = null;
  let omniVisionReady: Promise<OnnxSessionLike> | null = null;
  let d13bReady: Promise<D13bState> | null = null;
  let queue: Promise<void> = Promise.resolve();

  const emitProgress = (p: LocalDecisionProgress) => {
    try {
      options.onProgress?.(p);
    } catch {
      // never fail inference on a progress listener error
    }
  };

  async function fetchCachedBytes(
    model: LocalDecisionModelId,
    repo: string,
    path: string,
    stage: LocalDecisionProgress["stage"],
  ): Promise<Uint8Array> {
    const url = `${hfHost}/${repo}/resolve/main/${path}`;
    let cache: Cache | null = null;
    if (cacheName && typeof caches !== "undefined") {
      try {
        cache = await caches.open(cacheName);
        const hit = await cache.match(url);
        if (hit) return new Uint8Array(await hit.arrayBuffer());
      } catch {
        cache = null;
      }
    }
    const res = await fetchImpl(url);
    if (!res.ok) throw failure(-32603, `Failed to download ${path}: HTTP ${res.status}`);
    const total = Number(res.headers.get("content-length")) || 0;
    let buf: Uint8Array;
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let loaded = 0;
      let lastEmit = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        chunks.push(value);
        loaded += value.length;
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (now - lastEmit > 120) {
          lastEmit = now;
          emitProgress(makeProgress(model, stage, path, loaded, total));
        }
      }
      emitProgress(makeProgress(model, stage, path, loaded, total || loaded));
      buf = new Uint8Array(loaded);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.length;
      }
    } else {
      buf = new Uint8Array(await res.arrayBuffer());
      emitProgress(makeProgress(model, stage, path, buf.length, total || buf.length));
    }
    if (cache) {
      try {
        await cache.put(url, new Response(buf.slice(), { headers: { "content-type": "application/octet-stream" } }));
      } catch {
        // ignore quota / storage errors
      }
    }
    return buf;
  }

  async function createOmniSession(
    ort: OnnxRuntimeModuleLike,
    device: LocalDecisionDevice,
    name: string,
    stage: LocalDecisionProgress["stage"],
  ): Promise<OnnxSessionLike> {
    const repo = LOCAL_DECISION_REPOS["d1-omni-600m"];
    const graph = await fetchCachedBytes("d1-omni-600m", repo, `onnx/${name}.onnx`, stage);
    const data = await fetchCachedBytes("d1-omni-600m", repo, `onnx/${name}.onnx_data`, stage);
    return await ort.InferenceSession.create(graph, {
      executionProviders: [device],
      graphOptimizationLevel: "all",
      externalData: [{ path: `${name}.onnx_data`, data }],
    });
  }

  function ensureOmni(): Promise<OmniState> {
    if (omniReady) return omniReady;
    const loading = (async (): Promise<OmniState> => {
      const device = await detectDevice(options.device ?? "auto");
      const [rawOrt, tf] = await Promise.all([loadOnnxRuntime(), loadTransformers()]);
      const ort = unwrapOnnxRuntime(rawOrt);
      if (ort.env) {
        ort.env.logLevel = "error";
        if (options.wasmPaths && ort.env.wasm) ort.env.wasm.wasmPaths = options.wasmPaths;
        if (device === "wasm" && ort.env.wasm) {
          const isolated = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated;
          const cores = (globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator?.hardwareConcurrency;
          ort.env.wasm.numThreads = isolated ? Math.min(8, cores || 4) : 1;
        }
      }
      if (tf.env) {
        tf.env.allowLocalModels = false;
        if (options.hfHost) tf.env.remoteHost = `${hfHost}/`;
      }
      const repo = LOCAL_DECISION_REPOS["d1-omni-600m"];
      const cfgRes = await fetchImpl(`${hfHost}/${repo}/resolve/main/config.json`);
      if (!cfgRes.ok) throw failure(-32603, `Failed to load d1-omni config.json: HTTP ${cfgRes.status}`);
      const config = (await cfgRes.json()) as OmniConfig;
      const tok = await tf.AutoTokenizer.from_pretrained(repo, {
        progress_callback: (raw: unknown) => {
          const p = (raw ?? {}) as { status?: string; file?: string; loaded?: number; total?: number };
          if (p.status === "progress" && p.file && p.total) {
            emitProgress(makeProgress("d1-omni-600m", "tokenizer", p.file, p.loaded ?? 0, p.total));
          }
        },
      });
      const dtype = options.dtype ?? "q8";
      const decisionGraph = dtype === "q4" ? "decision_q4" : "decision_quantized";
      const embed = await createOmniSession(ort, device, "embed_tokens_quantized", "text");
      let decision: OnnxSessionLike;
      try {
        decision = await createOmniSession(ort, device, decisionGraph, "text");
      } catch (err) {
        await embed.release?.();
        throw err;
      }
      if (disposed) {
        await Promise.all([embed.release?.(), decision.release?.()]);
        throw failure(-32000, "Local decision provider has been disposed");
      }
      return { device, ort, tok, config, sessions: { embed, decision } };
    })();
    const entry = loading.catch((err) => {
      if (omniReady === entry) omniReady = null;
      throw err;
    });
    omniReady = entry;
    return entry;
  }

  function ensureOmniVision(state: OmniState): Promise<OnnxSessionLike> {
    if (state.sessions.vision) return Promise.resolve(state.sessions.vision);
    if (omniVisionReady) return omniVisionReady;
    const loading = createOmniSession(state.ort, state.device, "vision_encoder_fp16", "vision").then(
      async (session) => {
        if (disposed) {
          await session.release?.();
          throw failure(-32000, "Local decision provider has been disposed");
        }
        state.sessions.vision = session;
        return session;
      },
    );
    const entry = loading.catch((err) => {
      if (omniVisionReady === entry) omniVisionReady = null;
      throw err;
    });
    omniVisionReady = entry;
    return entry;
  }

  function ensureD13b(): Promise<D13bState> {
    if (d13bReady) return d13bReady;
    const loading = (async (): Promise<D13bState> => {
      const device = await detectDevice(options.device ?? "auto");
      const tf = await loadTransformers();
      if (!tf.AutoProcessor || !tf.AutoModelForImageTextToText || !tf.RawImage) {
        throw failure(
          -32603,
          "d1-3b requires @huggingface/transformers with AutoProcessor, AutoModelForImageTextToText, and RawImage",
        );
      }
      if (tf.env) {
        tf.env.allowLocalModels = false;
        if (options.hfHost) tf.env.remoteHost = `${hfHost}/`;
      }
      const repo = LOCAL_DECISION_REPOS["d1-3b"];
      const files: Record<string, [number, number]> = {};
      const progress_callback = (raw: unknown) => {
        const p = (raw ?? {}) as { status?: string; file?: string; loaded?: number; total?: number };
        if (p.status === "progress" && p.file && p.total) {
          files[p.file] = [p.loaded ?? 0, p.total];
          let loaded = 0;
          let total = 0;
          for (const [l, t] of Object.values(files)) {
            loaded += l;
            total += t;
          }
          emitProgress(makeProgress("d1-3b", "model", p.file, loaded, total));
        }
      };
      const processor = await tf.AutoProcessor.from_pretrained(repo, { progress_callback });
      if (!processor.tokenizer) {
        throw failure(-32603, "d1-3b AutoProcessor returned no tokenizer");
      }
      const dtype: LocalDecisionDtype | Record<string, LocalDecisionDtype> =
        options.dtype === "q8" ? "q8" : { embed_tokens: "q4", vision_encoder: "q8", decoder_model_merged: "q4" };
      const model = await tf.AutoModelForImageTextToText.from_pretrained(repo, {
        device,
        dtype,
        progress_callback,
      });
      if (disposed) {
        await model.dispose?.();
        throw failure(-32000, "Local decision provider has been disposed");
      }
      return { device, processor, tok: processor.tokenizer, model, RawImage: tf.RawImage };
    })();
    const entry = loading.catch((err) => {
      if (d13bReady === entry) d13bReady = null;
      throw err;
    });
    d13bReady = entry;
    return entry;
  }

  async function runOmni(
    questions: NormalizedLocalQuestion[],
    textState: DecisionText | null,
    images: Blob[],
    signal?: AbortSignal,
  ): Promise<DecisionResponse> {
    if (images.length > 1) {
      throw failure(-32602, "d1-omni-600m supports at most 1 image per request");
    }
    const state = await ensureOmni();
    if (signal?.aborted) throw cancelled();

    const { ort, tok, config } = state;
    const i64 = (arr: readonly number[], dims: readonly number[]) =>
      new ort.Tensor(
        "int64",
        BigInt64Array.from(arr, (v) => BigInt(v)),
        dims,
      );

    let prefixData: Float32Array | null = null;
    let prefixLen = 0;
    let maxLen = config.max_length ?? 16384;
    let noulDefault: { false?: string; true?: string } | null = null;
    let calibrate = true;

    if (images.length === 1) {
      const vision = await ensureOmniVision(state);
      if (signal?.aborted) throw cancelled();
      const decoded = await decodeImage(images[0]!);
      if (signal?.aborted) throw cancelled();
      const prep = preprocessVision(decoded.rgb, decoded.width, decoded.height);
      const visionFeeds = {
        pixel_values: new ort.Tensor("float32", prep.pixels, [prep.n, 1024, 768]),
        pixel_attention_mask: new ort.Tensor("int64", prep.mask, [prep.n, 1024]),
        spatial_shapes: new ort.Tensor("int64", prep.shapes, [prep.n, 2]),
      };
      let out: Record<string, OnnxTensorLike> | undefined;
      try {
        out = await vision.run(visionFeeds);
        const features = out.image_features!;
        prefixData = new Float32Array(features.data as Float32Array);
        prefixLen = features.dims[0]!;
      } finally {
        disposeTensors(out);
        disposeTensors(visionFeeds);
      }
      if (signal?.aborted) throw cancelled();
      maxLen = Math.min(config.image_text_length ?? 896, (config.max_length ?? 16384) - prefixLen);
      noulDefault = YES_NO;
      calibrate = false;
    }

    if (maxLen < 64) throw failure(-32602, "The image takes too many context positions");
    const rows = questions.map((q) => omniEncode(tok, textState ?? "", q, maxLen, noulDefault, false));
    const truncated = rows.some((r) => r.truncated);

    const embeds: Float32Array[] = [];
    for (const r of rows) {
      if (signal?.aborted) throw cancelled();
      const embFeeds = { input_ids: i64(r.ids, [1, r.ids.length]) };
      let embOut: Record<string, OnnxTensorLike> | undefined;
      try {
        embOut = await state.sessions.embed!.run(embFeeds);
        embeds.push(new Float32Array(embOut.inputs_embeds!.data as Float32Array));
      } finally {
        disposeTensors(embOut);
        disposeTensors(embFeeds);
      }
    }
    if (signal?.aborted) throw cancelled();

    const B = rows.length;
    const maxIds = Math.max(...rows.map((r) => r.ids.length));
    const L = prefixLen + maxIds;
    const D = embeds[0]!.length / rows[0]!.ids.length;
    const K = Math.max(...rows.map((r) => r.markers.length));
    const h = new Float32Array(B * L * D);
    const mask: number[] = [];
    const mpos: number[] = [];
    const mmask: number[] = [];
    const qtype: number[] = [];
    let textTokens = 0;

    rows.forEach((r, b) => {
      textTokens += r.ids.length;
      if (prefixData) h.set(prefixData, b * L * D);
      h.set(embeds[b]!, (b * L + prefixLen) * D);
      for (let t = 0; t < L; t++) mask.push(t < prefixLen + r.ids.length ? 1 : 0);
      for (let k = 0; k < K; k++) {
        mpos.push(k < r.markers.length ? r.markers[k]! : 0);
        mmask.push(k < r.markers.length ? 1 : 0);
      }
      qtype.push(OMNI_QTYPES[questions[b]!.type]);
    });

    const decisionFeeds = {
      inputs_embeds: new ort.Tensor("float32", h, [B, L, D]),
      attention_mask: i64(mask, [B, L]),
      prefix_len: i64(new Array<number>(B).fill(prefixLen), [B]),
      marker_pos: i64(mpos, [B, K]),
      marker_mask: i64(mmask, [B, K]),
      qtype: i64(qtype, [B]),
    };
    const temps = config.temperatures ?? {};
    const answers: Record<string, ReturnType<typeof buildDecisionAnswer>> = {};
    let out: Record<string, OnnxTensorLike> | undefined;
    try {
      out = await state.sessions.decision!.run(decisionFeeds);
      const logits = out.logits!.data as ArrayLike<number>;
      const Kout = out.logits!.dims[1]!;
      questions.forEach((q, b) => {
        const n = optionCount(q);
        const z: number[] = [];
        for (let i = 0; i < n; i++) z.push(Number(logits[b * Kout + i]!));
        if (calibrate) {
          const temp = temps[temperatureKey(q)] ?? temps[q.type] ?? 1;
          for (let i = 0; i < z.length; i++) z[i] = z[i]! / temp;
        }
        let p = softmax(z);
        if (q.type === "noul") p = [p[1]!, p[0]!]; // d1-omni reads noul as [false, true]
        answers[q.name] = buildDecisionAnswer(q, p);
      });
    } finally {
      disposeTensors(out);
      disposeTensors(decisionFeeds);
    }
    if (signal?.aborted) throw cancelled();

    return {
      model: "d1-omni-600m",
      provider: `local-${state.device}`,
      answers,
      ...(truncated ? { truncated: true } : {}),
      usage: {
        input_tokens: textTokens + prefixLen,
        output_tokens: 0,
        passes: 1,
        ...(prefixLen > 0 ? { image_tokens: prefixLen } : {}),
      },
    };
  }

  async function runD13b(
    questions: NormalizedLocalQuestion[],
    textState: DecisionText | null,
    images: Blob[],
    signal?: AbortSignal,
  ): Promise<DecisionResponse> {
    const state = await ensureD13b();
    if (signal?.aborted) throw cancelled();

    const loadedImages: TransformersRawImageLike[] = [];
    for (const blob of images) {
      if (signal?.aborted) throw cancelled();
      let img = (await state.RawImage.fromBlob(blob)).rgb();
      if (img.width * img.height > D1_3B_MAX_PIXELS) {
        const scale = Math.sqrt(D1_3B_MAX_PIXELS / (img.width * img.height));
        img = await Promise.resolve(
          img.resize(Math.max(1, Math.floor(img.width * scale)), Math.max(1, Math.floor(img.height * scale)), {
            resample: 3,
          }),
        );
      }
      loadedImages.push(img);
    }

    const imageMarkup = "<image>".repeat(loadedImages.length);
    const answers: Record<string, ReturnType<typeof buildDecisionAnswer>> = {};
    let inputTokens = 0;

    for (const q of questions) {
      if (signal?.aborted) throw cancelled();
      const prompt = render3b(state.tok, textState, q, imageMarkup);
      const inputs =
        loadedImages.length > 0
          ? await Promise.resolve(
              state.processor(loadedImages.length === 1 ? loadedImages[0] : loadedImages, prompt, {
                add_special_tokens: false,
              }),
            )
          : state.tok(prompt, { add_special_tokens: false });
      let outputs: Record<string, unknown> | undefined;
      try {
        const idsTensor = inputs.input_ids as { dims?: readonly number[] } | undefined;
        if (idsTensor?.dims && idsTensor.dims.length >= 2) {
          inputTokens += idsTensor.dims[1]!;
        } else {
          inputTokens += state.tok.encode(prompt, { add_special_tokens: false }).length;
        }
        outputs = await state.model(inputs);
        const logits = outputs.logits as TransformersTensorLike;
        const data = logits.data as ArrayLike<number>;
        const T = logits.dims[1]!;
        const V = logits.dims[2]!;
        const offset = (T - 1) * V;
        const groups = readoutIds3b(state.tok, q);
        const scores = groups.map((g) => {
          if (g.length === 0) return -Infinity;
          let best = -Infinity;
          for (const id of g) {
            const val = Number(data[offset + id]!);
            if (val > best) best = val;
          }
          return best;
        });
        answers[q.name] = buildDecisionAnswer(q, softmax(scores));
      } finally {
        disposeTensors(outputs);
        disposeTensors(inputs);
      }
    }
    if (signal?.aborted) throw cancelled();

    return {
      model: "d1-3b",
      provider: `local-${state.device}`,
      answers,
      usage: {
        input_tokens: inputTokens,
        output_tokens: 0,
        passes: questions.length,
      },
    };
  }

  function enqueue<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (disposed) return Promise.reject(failure(-32000, "Local decision provider has been disposed"));
    if (signal?.aborted) return Promise.reject(cancelled());
    const run = queue.then(() => {
      if (disposed) throw failure(-32000, "Local decision provider has been disposed");
      if (signal?.aborted) throw cancelled();
      return task();
    });
    // Hold the queue until the underlying inference settles even if the caller aborts early.
    queue = run.then(
      () => {},
      () => {},
    );
    return raceAbort(run, signal);
  }

  return {
    async preload(model = defaultModel) {
      if (disposed) throw failure(-32000, "Local decision provider has been disposed");
      const resolved = resolveLocalModelId(model, defaultModel);
      if (resolved === "d1-3b") {
        const s = await ensureD13b();
        return { model: resolved, device: s.device };
      }
      const s = await ensureOmni();
      return { model: resolved, device: s.device };
    },

    async decide<const Q extends DecisionQuestions>(
      request: DecisionRequest<Q>,
      { signal }: { signal?: AbortSignal } = {},
    ): Promise<DecisionResponse<Q>> {
      const modelId = resolveLocalModelId(request.model, defaultModel);
      const questions = normalizeLocalQuestions(request.questions, modelId);
      const { textState, images } = await extractRequestMedia(request, fetchImpl, signal, allowRemoteImages);
      return (await enqueue(
        () =>
          modelId === "d1-3b"
            ? runD13b(questions, textState, images, signal)
            : runOmni(questions, textState, images, signal),
        signal,
      )) as DecisionResponse<Q>;
    },

    async models({ signal }: { signal?: AbortSignal } = {}): Promise<DecisionModelInfo[]> {
      if (signal?.aborted) throw cancelled();
      return LOCAL_DECISION_MODELS.map((m) => ({
        ...m,
        inputModalities: m.inputModalities ? [...m.inputModalities] : undefined,
        outputModalities: m.outputModalities ? [...m.outputModalities] : undefined,
        answers: [...m.answers],
      }));
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await queue;
      const omni = omniReady;
      const vision = omniVisionReady;
      const d13b = d13bReady;
      omniReady = null;
      omniVisionReady = null;
      d13bReady = null;
      const released = new Set<OnnxSessionLike>();
      const releaseOnce = async (s?: OnnxSessionLike | null) => {
        if (!s || released.has(s)) return;
        released.add(s);
        await s.release?.();
      };
      if (omni) {
        const s = await omni.catch(() => null);
        if (s) {
          await Promise.all([
            releaseOnce(s.sessions.embed),
            releaseOnce(s.sessions.decision),
            releaseOnce(s.sessions.vision),
          ]);
        }
      }
      if (vision) {
        const v = await vision.catch(() => null);
        await releaseOnce(v);
      }
      if (d13b) {
        const s = await d13b.catch(() => null);
        if (s) await s.model.dispose?.();
      }
    },
  };
}

// ------------------------------------------------------------------ Web Worker bridge

/** Minimal `Worker` shape so callers can pass a browser `Worker` or a test stub. */
export interface DecisionWorkerLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message" | "error", listener: (event: unknown) => void): void;
  removeEventListener(type: "message" | "error", listener: (event: unknown) => void): void;
  terminate(): void;
}

/** Minimal `DedicatedWorkerGlobalScope` shape for `attachLocalDecisionWorker`. */
export interface DecisionWorkerScopeLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

type WorkerRequest =
  | { type: "preload"; id: number; model?: LocalDecisionModelId }
  | { type: "decide"; id: number; request: DecisionRequest }
  | { type: "models"; id: number }
  | { type: "cancel"; id: number }
  | { type: "dispose"; id: number };

type WorkerReply =
  | { type: "progress"; progress: LocalDecisionProgress }
  | { type: "result"; id: number; result: unknown }
  | { type: "error"; id: number; code?: number; message: string; data?: unknown };

/**
 * Attaches a local decision provider to a Web Worker's global scope (`self`).
 * Drop this into a two-line module worker file and connect to it with
 * {@link createWorkerDecisionProvider} so WASM fallback & image preprocessing stay off the UI thread.
 */
export function attachLocalDecisionWorker(
  scope: DecisionWorkerScopeLike = globalThis as unknown as DecisionWorkerScopeLike,
  options: LocalDecisionOptions = {},
): () => void {
  const provider = createLocalDecisionProvider({
    ...options,
    onProgress: (progress) => {
      options.onProgress?.(progress);
      scope.postMessage({ type: "progress", progress } satisfies WorkerReply);
    },
  });
  const pending = new Map<number, AbortController>();

  const onMessage = (event: { data: unknown }) => {
    const msg = event.data as WorkerRequest | null | undefined;
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
    if (msg.type === "cancel") {
      pending.get(msg.id)?.abort();
      return;
    }
    const id = msg.id;
    const controller = new AbortController();
    pending.set(id, controller);
    void (async () => {
      try {
        let result: unknown;
        if (msg.type === "preload") result = await provider.preload(msg.model);
        else if (msg.type === "models") result = await provider.models({ signal: controller.signal });
        else if (msg.type === "decide") result = await provider.decide(msg.request, { signal: controller.signal });
        else if (msg.type === "dispose") {
          for (const c of pending.values()) c.abort();
          await provider.dispose();
          result = null;
        } else {
          throw failure(-32601, `Unknown worker message type "${String((msg as { type?: unknown }).type)}"`);
        }
        scope.postMessage({ type: "result", id, result } satisfies WorkerReply);
      } catch (err) {
        const { code, data } = (err ?? {}) as { code?: unknown; data?: unknown };
        const message = err instanceof Error ? err.message : String(err);
        scope.postMessage({
          type: "error",
          id,
          code: typeof code === "number" ? code : -32603,
          message,
          data,
        } satisfies WorkerReply);
      } finally {
        if (pending.get(id) === controller) pending.delete(id);
      }
    })();
  };

  scope.addEventListener("message", onMessage);
  return () => {
    scope.removeEventListener("message", onMessage);
    for (const c of pending.values()) c.abort();
    pending.clear();
    void provider.dispose();
  };
}

export interface WorkerDecisionOptions {
  /** Default model when `request.model` is omitted. */
  model?: LocalDecisionModelId;
  /** Called with download progress reported by the worker. */
  onProgress?: (progress: LocalDecisionProgress) => void;
}

/**
 * Connects a main-thread {@link LocalDecisionProvider} to a Web Worker running
 * {@link attachLocalDecisionWorker}. Accepts either an existing `Worker` or a lazy factory
 * `() => new Worker(...)` called on the first `preload()` / `decide()` / `models()`.
 */
export function createWorkerDecisionProvider(
  workerOrFactory: DecisionWorkerLike | (() => DecisionWorkerLike),
  options: WorkerDecisionOptions = {},
): LocalDecisionProvider {
  const isFactory = typeof workerOrFactory === "function";
  let worker: DecisionWorkerLike | null = isFactory ? null : workerOrFactory;
  let workerError: Error | null = null;
  let disposed = false;
  let nextId = 1;
  const inflight = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const onMessage = (event: unknown) => {
    const msg = (event as { data?: WorkerReply }).data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "progress") {
      try {
        options.onProgress?.(msg.progress);
      } catch {
        // ignore listener errors
      }
      return;
    }
    const entry = inflight.get(msg.id);
    if (!entry) return;
    inflight.delete(msg.id);
    if (msg.type === "result") entry.resolve(msg.result);
    else entry.reject(failure(msg.code ?? -32603, msg.message, msg.data));
  };

  const detachAndDrop = (w: DecisionWorkerLike) => {
    w.removeEventListener("message", onMessage);
    w.removeEventListener("error", onError);
    try {
      w.terminate();
    } catch {
      // ignore termination errors
    }
  };

  const onError = (event: unknown) => {
    const message =
      (event as { message?: string } | null)?.message ||
      (event instanceof Error ? event.message : "Local decision worker crashed");
    const err = failure(-32603, message);
    if (worker) {
      const dead = worker;
      worker = null;
      detachAndDrop(dead);
    }
    if (!isFactory) workerError = err;
    for (const { reject } of inflight.values()) reject(err);
    inflight.clear();
  };

  const attach = (w: DecisionWorkerLike) => {
    w.addEventListener("message", onMessage);
    w.addEventListener("error", onError);
    return w;
  };

  if (worker) attach(worker);

  const ensureWorker = (): DecisionWorkerLike => {
    if (disposed) throw failure(-32000, "Local decision provider has been disposed");
    if (workerError) throw workerError;
    if (!worker) worker = attach((workerOrFactory as () => DecisionWorkerLike)());
    return worker;
  };

  const call = <T>(build: (id: number) => WorkerRequest, signal?: AbortSignal): Promise<T> => {
    if (disposed) return Promise.reject(failure(-32000, "Local decision provider has been disposed"));
    if (signal?.aborted) return Promise.reject(cancelled());
    let w: DecisionWorkerLike;
    try {
      w = ensureWorker();
    } catch (err) {
      return Promise.reject(err);
    }
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const onAbort = () => {
        if (!inflight.delete(id)) return;
        cleanup();
        w.postMessage({ type: "cancel", id } satisfies WorkerRequest);
        reject(cancelled());
      };
      inflight.set(id, {
        resolve: (v) => {
          cleanup();
          resolve(v as T);
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      w.postMessage(build(id));
    });
  };

  return {
    preload(model = options.model) {
      return call<{ model: LocalDecisionModelId; device: LocalDecisionDevice }>((id) => ({
        type: "preload",
        id,
        model,
      }));
    },

    decide<const Q extends DecisionQuestions>(
      request: DecisionRequest<Q>,
      { signal }: { signal?: AbortSignal } = {},
    ): Promise<DecisionResponse<Q>> {
      const req = !request.model && options.model ? { ...request, model: options.model } : request;
      return call<DecisionResponse<Q>>((id) => ({ type: "decide", id, request: req }), signal);
    },

    models({ signal }: { signal?: AbortSignal } = {}): Promise<DecisionModelInfo[]> {
      return call<DecisionModelInfo[]>((id) => ({ type: "models", id }), signal);
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const err = failure(-32000, "Local decision provider has been disposed");
      for (const { reject } of inflight.values()) reject(err);
      inflight.clear();
      if (worker) {
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
        try {
          worker.postMessage({ type: "dispose", id: nextId++ } satisfies WorkerRequest);
        } catch {
          // worker may already be terminated
        }
        worker.terminate();
        worker = null;
      }
    },
  };
}
