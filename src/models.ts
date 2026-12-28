/**
 * Model lists of model APIs (`GET /models`), read without per-provider code.
 *
 * The common ground is OpenAI's shape, `{ data: [{ id, ... }] }`, which every OpenAI-compatible
 * server returns. OpenRouter's entries carry the most information under the same shape, so its
 * field names are the vocabulary here (`name`, `description`, `context_length`, `pricing`,
 * `architecture.*_modalities`); a few other spellings of the same facts are read too (Vercel AI
 * Gateway, Anthropic, Gemini). A field that is missing is left out, never guessed: plain OpenAI
 * gives ids only, OpenRouter nearly everything.
 *
 * For a provider with a list in another shape, pass your own `ModelSource` function.
 */

import type { FetchLike } from "./protocol.js";

/** Benchmark results of a model. Name their source where you show them. */
export interface ModelBenchmarks {
  /**
   * Artificial Analysis' indexes (higher is better), without `_index`: `coding_agent`, `intelligence`,
   * `legal`, … All but `openness`, which is about the license.
   */
  indexes?: Record<string, number>;
  /**
   * Elo in Design Arena, where people choose the better of two results, by arena (`models`,
   * `agents`) and category (`website`, `3d`, …). Only comparable within a category.
   */
  elo?: Record<string, Record<string, number>>;
}

/** One model of a model API's list, in the fields this module reads. */
export interface ModelInfo {
  /** The id to send as `model` (Gemini's `models/` prefix removed). */
  id: string;
  /** Display name, when the API has one. */
  name?: string;
  description?: string;
  /** Maximum input context in tokens. */
  contextLength?: number;
  /** Maximum output tokens per response. */
  maxOutputTokens?: number;
  inputModalities?: string[];
  outputModalities?: string[];
  /** USD per token, as the API reports it. */
  pricing?: { prompt?: number; completion?: number };
  /** The API's own kind of model, e.g. Vercel's `"language"` / `"embedding"` / `"image"`. */
  type?: string;
  /** Gemini: the API methods this model accepts (`generateContent`, `embedContent`, ...). */
  supportedMethods?: string[];
  /** The API paths the model can be used with (OpenRouter's `endpoints`, e.g. `/api/v1/chat/completions`). */
  endpoints?: string[];
  /**
   * Reasoning effort levels the model accepts, from OpenRouter's `reasoning.supported_efforts`
   * (sent as `reasoning: { effort }`, which OpenRouter maps to each upstream provider).
   */
  reasoningEfforts?: string[];
  /** The effort the model uses when none is sent (OpenRouter's `reasoning.default_effort`). */
  defaultEffort?: string;
  /** From OpenRouter's `benchmarks`, which not every model has. */
  benchmarks?: ModelBenchmarks;
}

/** The wire protocol a list is fetched with (auth headers and URL differ, the parsing does not). */
export type ModelListProtocol = "openai" | "anthropic" | "gemini";

export interface FetchModelListOptions {
  /** API base URL, e.g. `https://openrouter.ai/api/v1` (the list is `${baseUrl}/models`). */
  baseUrl: string;
  /** Optional for OpenRouter and Vercel AI Gateway, whose lists are public. */
  apiKey?: string;
  protocol?: ModelListProtocol;
  headers?: Record<string, string>;
  fetch?: FetchLike;
  signal?: AbortSignal;
}

/** Your own list source, e.g. for an API whose list is in another shape. */
export type ModelSource = (options: FetchModelListOptions & { fetch: FetchLike }) => Promise<ModelInfo[]>;

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

function num(v: unknown): number | undefined {
  // `Number("")` is 0: a blank string is no number.
  const n = typeof v === "string" ? (v.trim() ? Number(v) : Number.NaN) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

/** A token limit: positive, or not given (0 and -1 are "unknown" in some lists). */
function limit(v: unknown): number | undefined {
  const n = num(v);
  return n !== undefined && n > 0 ? n : undefined;
}

/** An array of strings; an explicit empty array stays empty (it says "none"). */
function strings(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
}

/** Parses one entry of a model list; `undefined` when it has no usable id. */
export function parseModelEntry(entry: unknown): ModelInfo | undefined {
  if (!isRecord(entry)) return undefined;
  // Gemini has no `id`: its `name` is the id ("models/gemini-2.5-pro") and `displayName` the name.
  const ownId = str(entry.id);
  const id = ownId ?? str(entry.name)?.replace(/^models\//, "");
  if (!id) return undefined;
  const name = (ownId ? str(entry.name) : undefined) ?? str(entry.display_name) ?? str(entry.displayName);
  const top = isRecord(entry.top_provider) ? entry.top_provider : {};
  const arch = isRecord(entry.architecture) ? entry.architecture : {};
  const modalities = isRecord(entry.modalities) ? entry.modalities : {};
  const pricing = isRecord(entry.pricing) ? entry.pricing : undefined;
  // OpenRouter reports "-1" for routers whose price depends on the model they pick.
  const price = (v: unknown) => {
    const n = num(v);
    return n !== undefined && n >= 0 ? n : undefined;
  };
  const prompt = pricing ? price(pricing.prompt ?? pricing.input) : undefined;
  const completion = pricing ? price(pricing.completion ?? pricing.output) : undefined;

  const info: ModelInfo = { id };
  const set = <K extends keyof ModelInfo>(key: K, value: ModelInfo[K] | undefined) => {
    if (value !== undefined) info[key] = value;
  };
  set("name", name !== id ? name : undefined);
  set("description", str(entry.description));
  set(
    "contextLength",
    limit(entry.context_length) ??
      limit(entry.context_window) ??
      limit(top.context_length) ??
      limit(entry.max_input_tokens) ??
      limit(entry.inputTokenLimit),
  );
  set(
    "maxOutputTokens",
    limit(top.max_completion_tokens) ??
      limit(entry.max_output_tokens) ??
      limit(entry.max_tokens) ??
      limit(entry.outputTokenLimit),
  );
  set("inputModalities", strings(arch.input_modalities) ?? strings(modalities.input));
  set("outputModalities", strings(arch.output_modalities) ?? strings(modalities.output));
  if (prompt !== undefined || completion !== undefined) {
    info.pricing = {
      ...(prompt !== undefined ? { prompt } : {}),
      ...(completion !== undefined ? { completion } : {}),
    };
  }
  set("type", str(entry.type));
  set("supportedMethods", strings(entry.supportedGenerationMethods));
  set("endpoints", strings(entry.endpoints));
  // OpenRouter only for now: other lists report reasoning in other shapes, sent in other fields.
  const reasoning = isRecord(entry.reasoning) ? entry.reasoning : undefined;
  if (reasoning) {
    const efforts = strings(reasoning.supported_efforts);
    if (efforts && efforts.length > 0) info.reasoningEfforts = sortEfforts(efforts);
    set("defaultEffort", str(reasoning.default_effort));
  }
  set("benchmarks", parseBenchmarks(entry.benchmarks));
  return info;
}

/** OpenRouter's `benchmarks`; what is no number is left out. */
function parseBenchmarks(raw: unknown): ModelBenchmarks | undefined {
  if (!isRecord(raw)) return undefined;
  const indexes = new Map<string, number>();
  for (const [key, value] of Object.entries(isRecord(raw.artificial_analysis) ? raw.artificial_analysis : {})) {
    const score = num(value);
    if (key.endsWith("_index") && key !== "openness_index" && score !== undefined) {
      indexes.set(key.slice(0, -"_index".length), score);
    }
  }
  const elo = new Map<string, Map<string, number>>();
  for (const result of Array.isArray(raw.design_arena) ? raw.design_arena : []) {
    if (!isRecord(result)) continue;
    const [arena, category, score] = [str(result.arena), str(result.category), num(result.elo)];
    if (!arena || !category || score === undefined) continue;
    elo.set(arena, (elo.get(arena) ?? new Map<string, number>()).set(category, score));
  }
  if (indexes.size === 0 && elo.size === 0) return undefined;
  return {
    ...(indexes.size > 0 ? { indexes: Object.fromEntries(indexes) } : {}),
    ...(elo.size > 0
      ? { elo: Object.fromEntries([...elo].map(([arena, scores]) => [arena, Object.fromEntries(scores)])) }
      : {}),
  };
}

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Efforts from least to most (OpenRouter lists them alphabetically); unknown ones last. */
export function sortEfforts(efforts: string[]): string[] {
  const rank = (e: string) => {
    const i = EFFORT_ORDER.indexOf(e);
    return i === -1 ? EFFORT_ORDER.length : i;
  };
  return [...new Set(efforts)].sort((a, b) => rank(a) - rank(b));
}

/** Parses a model list response: `{ data: [...] }` (OpenAI and most others), `{ models: [...] }` (Gemini) or a bare array. */
export function parseModelList(body: unknown): ModelInfo[] {
  const list = Array.isArray(body)
    ? body
    : isRecord(body)
      ? Array.isArray(body.data)
        ? body.data
        : Array.isArray(body.models)
          ? body.models
          : []
      : [];
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  for (const entry of list) {
    const info = parseModelEntry(entry);
    if (info && !seen.has(info.id)) {
      seen.add(info.id);
      out.push(info);
    }
  }
  return out;
}

const NON_CHAT_TYPES = new Set([
  "embedding",
  "image",
  "video",
  "speech",
  "audio",
  "transcription",
  "moderation",
  "rerank",
]);

/** Ids that name no chat model, for lists with ids only (plain OpenAI, Ollama). */
const NON_CHAT_ID = /(embed|rerank|tts|whisper|transcri|dall-e|moderation|realtime|sora|^gpt-image|-image-\d|audio)/i;

/**
 * Whether a model can serve chat: it outputs text, by what the list says, and only when the
 * list says nothing, by its id.
 */
export function isChatModel(model: ModelInfo): boolean {
  // OpenRouter lists batch-only variants (`…:batch`) that chat/completions refuses.
  if (model.endpoints && !model.endpoints.some((e) => e.endsWith("/chat/completions"))) return false;
  if (model.outputModalities) return model.outputModalities.includes("text");
  if (model.type && NON_CHAT_TYPES.has(model.type)) return false;
  if (model.supportedMethods) return model.supportedMethods.includes("generateContent");
  if (model.type === "language") return true;
  return !NON_CHAT_ID.test(model.id);
}

/** Whether `baseUrl` is OpenAI's own API, which is stricter than the compatible ones. */
export function isOpenAiUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === "api.openai.com";
  } catch {
    return false;
  }
}

/** Fetches and parses `${baseUrl}/models` with the auth headers of the given wire protocol. */
export async function fetchModelList(options: FetchModelListOptions): Promise<ModelInfo[]> {
  const protocol = options.protocol ?? "openai";
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const headers: Record<string, string> = { accept: "application/json" };
  let url = `${baseUrl}/models`;
  if (protocol === "anthropic") {
    url += "?limit=1000";
    if (options.apiKey) headers["x-api-key"] = options.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers["anthropic-dangerous-direct-browser-access"] = "true";
  } else if (protocol === "gemini") {
    url += "?pageSize=1000";
    if (options.apiKey) headers["x-goog-api-key"] = options.apiKey;
  } else if (options.apiKey) {
    headers.authorization = `Bearer ${options.apiKey}`;
  }
  // The caller's headers win, whatever their case ("Authorization" replaces "authorization").
  for (const key of Object.keys(options.headers ?? {})) delete headers[key.toLowerCase()];
  const res = await doFetch(url, {
    method: "GET",
    headers: { ...headers, ...options.headers },
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!res.ok) {
    throw new Error(`Model list request failed (${res.status}) for ${url}`);
  }
  return parseModelList(await res.json());
}

/**
 * One line of facts for a model picker, e.g. `"200K context · $3 / $15 per 1M tokens"`. With
 * `benchmarks` also the two main indexes: `"coding 60, intelligence 65 (Artificial Analysis)"`.
 */
export function describeModel(model: ModelInfo, options: { benchmarks?: boolean } = {}): string | undefined {
  const parts: string[] = [];
  if (model.contextLength) parts.push(`${formatTokens(model.contextLength)} context`);
  const p = model.pricing;
  if (p?.prompt !== undefined && p.completion !== undefined) {
    parts.push(
      p.prompt === 0 && p.completion === 0
        ? "free"
        : `$${formatPrice(p.prompt)} / $${formatPrice(p.completion)} per 1M tokens`,
    );
  }
  if (options.benchmarks) {
    const { coding_agent: coding, intelligence } = model.benchmarks?.indexes ?? {};
    const scores = [
      ...(coding !== undefined ? [`coding ${coding}`] : []),
      ...(intelligence !== undefined ? [`intelligence ${intelligence}`] : []),
    ];
    if (scores.length > 0) parts.push(`${scores.join(", ")} (Artificial Analysis)`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function formatPrice(perToken: number): string {
  const perMillion = perToken * 1_000_000;
  return perMillion >= 10 ? String(Math.round(perMillion * 10) / 10) : String(+perMillion.toPrecision(3));
}
