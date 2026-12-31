/**
 * Prompt encoding, option readout, image extraction, and answer building for local in-browser
 * Liquid AI d1 decision models (`d1-omni-600M` and `d1-3B`).
 *
 * Ports of the upstream `prompt.py` / `open-d1-webgpu/prompt.js` logic, adapted to `acp-web`'s
 * `DecisionRequest` / `DecisionResponse` types. Zero runtime dependencies.
 */
import type {
  ChoiceAnswer,
  DecisionAsset,
  DecisionModelInfo,
  DecisionQuestions,
  DecisionRequest,
  DecisionText,
  NoulAnswer,
  ScoreAnswer,
} from "./decisions.js";
import type { FetchLike } from "./protocol.js";

/** Question types natively supported by the local d1 models (`predicate` aliases `noul`). */
export const ACCEPTED_LOCAL_QUESTION_TYPES = ["noul", "predicate", "choice", "score"] as const;

export type LocalDecisionModelId = "d1-omni-600m" | "d1-3b";

export const DEFAULT_LOCAL_DECISION_MODEL: LocalDecisionModelId = "d1-omni-600m";

export const LOCAL_DECISION_REPOS: Record<LocalDecisionModelId, string> = {
  "d1-omni-600m": "onnx-community/d1-omni-600M-ONNX",
  "d1-3b": "onnx-community/d1-3B-ONNX",
};

export const LOCAL_DECISION_MODELS: readonly DecisionModelInfo[] = [
  {
    id: "d1-omni-600m",
    name: "Liquid d1-omni 600M (local)",
    description: "In-browser WebGPU/WASM decision model (onnx-community/d1-omni-600M-ONNX, text & image)",
    contextLength: 16384,
    inputModalities: ["text", "image"],
    outputModalities: ["decisions"],
    answers: ["judgments"],
  },
  {
    id: "d1-3b",
    name: "Liquid d1 3B (local)",
    description: "In-browser WebGPU/WASM decision model (onnx-community/d1-3B-ONNX, text & image)",
    contextLength: 32768,
    inputModalities: ["text", "image"],
    outputModalities: ["decisions"],
    answers: ["judgments"],
  },
];

const MODEL_ALIASES: Record<string, LocalDecisionModelId> = {
  "d1-omni-600m": "d1-omni-600m",
  "onnx-community/d1-omni-600m-onnx": "d1-omni-600m",
  "liquidai/d1-omni-600m": "d1-omni-600m",
  "d1-3b": "d1-3b",
  "onnx-community/d1-3b-onnx": "d1-3b",
  "liquidai/d1-3b": "d1-3b",
};

/** Minimal tokenizer surface needed by both `d1-omni-600M` and `d1-3B`. */
export interface LocalTokenizerLike {
  encode(text: string, options?: { add_special_tokens?: boolean }): number[];
  bos_token_id?: number | null;
}

export type NormalizedLocalQuestion =
  | {
      name: string;
      type: "noul";
      instructions: string;
      criteria: { true?: string; false?: string } | null;
    }
  | {
      name: string;
      type: "choice";
      instructions: string;
      criteria: Record<string, string | null>;
    }
  | {
      name: string;
      type: "score";
      instructions: string;
      criteria: string[];
    };

function localError(code: number, message: string, data?: unknown): Error {
  return Object.assign(new Error(message), data === undefined ? { code } : { code, data });
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Resolves a model alias or Hugging Face repo id to a supported local model id. */
export function resolveLocalModelId(
  model: string | undefined,
  fallback: LocalDecisionModelId = DEFAULT_LOCAL_DECISION_MODEL,
): LocalDecisionModelId {
  if (!model) return fallback;
  const resolved = MODEL_ALIASES[model.trim().toLowerCase()];
  if (!resolved) {
    throw localError(
      -32602,
      `Unknown local decision model "${model}". Supported local models: ${Object.keys(LOCAL_DECISION_REPOS).join(", ")}`,
    );
  }
  return resolved;
}

/** Python's `json.dumps(x, ensure_ascii=False)` with its default `", "` / `": "` separators. */
export function pyDumps(x: unknown): string {
  if (x === null || x === undefined) return "null";
  if (typeof x === "string" || typeof x === "number" || typeof x === "boolean") return JSON.stringify(x);
  if (Array.isArray(x)) return "[" + x.map(pyDumps).join(", ") + "]";
  return (
    "{" +
    Object.entries(x as Record<string, unknown>)
      .map(([k, v]) => JSON.stringify(k) + ": " + pyDumps(v))
      .join(", ") +
    "}"
  );
}

const formatCriterion = (v: unknown): string => (typeof v === "string" ? v : pyDumps(v));

function formatInstructions(v: DecisionText | null | undefined): string {
  if (v == null) return "";
  return typeof v === "string" ? v : pyDumps(v);
}

/**
 * Validates and normalizes `DecisionQuestions` for a local d1 model.
 * Unsupported question types fail with `-32400` and `data.accepted_question_types`.
 */
export function normalizeLocalQuestions(
  questions: DecisionQuestions,
  model: LocalDecisionModelId,
): NormalizedLocalQuestion[] {
  const entries = Object.entries(questions);
  if (entries.length === 0) {
    throw localError(-32602, "Invalid params: `questions` must be an object with at least one question");
  }
  const out: NormalizedLocalQuestion[] = [];
  for (const [name, raw] of entries) {
    if (!isRecord(raw) || typeof raw.type !== "string") {
      throw localError(-32602, `Invalid question "${name}": missing string \`type\``);
    }
    const { type } = raw;
    if (type === "noul" || type === "predicate") {
      let criteria: { true?: string; false?: string } | null = null;
      if (isRecord(raw.criteria)) {
        const t = raw.criteria.true;
        const f = raw.criteria.false;
        if (t != null || f != null) {
          criteria = {
            ...(t != null ? { true: formatCriterion(t) } : {}),
            ...(f != null ? { false: formatCriterion(f) } : {}),
          };
        }
      }
      out.push({
        name,
        type: "noul",
        instructions: formatInstructions(raw.instructions as DecisionText | null | undefined),
        criteria,
      });
    } else if (type === "choice") {
      if (!isRecord(raw.criteria)) {
        throw localError(-32602, `Invalid choice question "${name}": \`criteria\` must be an object`);
      }
      const critEntries = Object.entries(raw.criteria);
      if (critEntries.length < 2) {
        throw localError(-32602, `Invalid choice question "${name}": requires at least 2 options`);
      }
      const criteria: Record<string, string | null> = {};
      for (const [opt, desc] of critEntries) {
        criteria[opt] = desc == null ? null : formatCriterion(desc);
      }
      out.push({
        name,
        type: "choice",
        instructions: formatInstructions(raw.instructions as DecisionText | null | undefined),
        criteria,
      });
    } else if (type === "score") {
      if (!Array.isArray(raw.criteria) || raw.criteria.length < 2) {
        throw localError(-32602, `Invalid score question "${name}": \`criteria\` must have at least 2 levels`);
      }
      if (model === "d1-3b" && raw.criteria.length > 10) {
        throw localError(-32602, `Invalid score question "${name}": d1-3b supports at most 10 score levels (0-9)`);
      }
      out.push({
        name,
        type: "score",
        instructions: formatInstructions(raw.instructions as DecisionText | null | undefined),
        criteria: raw.criteria.map(formatCriterion),
      });
    } else {
      throw localError(
        -32400,
        `Question type "${type}" is not supported by local model "${model}". Supported types: ${ACCEPTED_LOCAL_QUESTION_TYPES.join(", ")}`,
        { accepted_question_types: [...ACCEPTED_LOCAL_QUESTION_TYPES] },
      );
    }
  }
  return out;
}

const IMAGE_MIMES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/** Decodes base64 (optionally prefixed with a `data:` URI) into a `Blob`. */
export function base64ToBlob(data: string, mimeType: string): Blob {
  const comma = data.startsWith("data:") ? data.indexOf(",") : -1;
  const raw = comma >= 0 ? data.slice(comma + 1) : data;
  const bin = atob(raw.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

function assetToBlob(name: string, asset: DecisionAsset): Blob {
  if (asset.type === "document" || asset.format === "pdf") {
    throw localError(
      -32400,
      `Asset "${name}" is a PDF/document; local decision models support images (png, jpg, webp) only`,
    );
  }
  const mime = IMAGE_MIMES[asset.format?.toLowerCase() ?? ""];
  if (!mime) {
    throw localError(-32602, `Asset "${name}" has unsupported image format "${String(asset.format)}"`);
  }
  if (typeof asset.data_base64 !== "string" || !asset.data_base64) {
    throw localError(-32602, `Asset "${name}" is missing \`data_base64\``);
  }
  return base64ToBlob(asset.data_base64, mime);
}

async function imageUrlToBlob(
  url: string,
  fetchImpl: FetchLike,
  allowRemoteImages: boolean,
  signal?: AbortSignal,
): Promise<Blob> {
  if (url.startsWith("data:")) {
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
    if (!match) throw localError(-32602, "Invalid data: URL in image_url");
    const mime = match[1] || "image/png";
    if (!mime.startsWith("image/")) {
      throw localError(-32400, `Unsupported data URL MIME type "${mime}": expected an image`);
    }
    if (match[2]) return base64ToBlob(match[3]!, mime);
    return new Blob([decodeURIComponent(match[3]!)], { type: mime });
  }
  if (!allowRemoteImages) {
    throw localError(
      -32400,
      "Remote image_url fetching is disabled by default; pass a data:image/ URL or assets entry (or set allowRemoteImages: true)",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw localError(-32602, "Invalid image_url");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "blob:") {
    throw localError(-32400, `Unsupported image_url protocol "${parsed.protocol}"`);
  }
  const res = await fetchImpl(url, { signal });
  if (!res.ok) throw localError(-32602, `Could not load image_url (${res.status})`);
  return await res.blob();
}

function isMultimodalStateArray(state: unknown): state is readonly Record<string, unknown>[] {
  if (!Array.isArray(state) || state.length === 0) return false;
  let hasImage = false;
  for (const part of state) {
    if (!isRecord(part) || typeof part.type !== "string") return false;
    if (part.type === "image_url") hasImage = true;
    else if (part.type !== "text") return false;
  }
  return hasImage;
}

/**
 * Extracts text state and image `Blob`s from `DecisionRequest.state` and `DecisionRequest.assets`.
 * Accepts images in `assets` (`png`/`jpg`/`jpeg`/`webp`) and/or OpenAI-style `image_url` parts in `state`.
 * Non-`data:` `image_url`s are rejected unless `allowRemoteImages` is `true`.
 */
export async function extractRequestMedia(
  request: DecisionRequest,
  fetchImpl: FetchLike = (input, init) => globalThis.fetch(input, init),
  signal?: AbortSignal,
  allowRemoteImages = false,
): Promise<{ textState: DecisionText | null; images: Blob[] }> {
  const images: Blob[] = [];
  if (request.assets) {
    for (const [name, asset] of Object.entries(request.assets)) {
      images.push(assetToBlob(name, asset));
    }
  }
  let textState: DecisionText | null = request.state ?? null;
  if (isMultimodalStateArray(request.state)) {
    const texts: string[] = [];
    for (const part of request.state) {
      if (part.type === "text" && typeof part.text === "string") {
        texts.push(part.text);
      } else if (part.type === "image_url") {
        const ref = part.image_url;
        const url = typeof ref === "string" ? ref : isRecord(ref) && typeof ref.url === "string" ? ref.url : null;
        if (!url) throw localError(-32602, "Invalid image_url part in state");
        images.push(await imageUrlToBlob(url, fetchImpl, allowRemoteImages, signal));
      }
    }
    textState = texts.length > 0 ? texts.join("\n") : null;
  }
  return { textState, images };
}

// ------------------------------------------------------------------ d1-omni-600M

export const OMNI_QTYPES: Record<NormalizedLocalQuestion["type"], number> = {
  choice: 0,
  score: 1,
  noul: 2,
};

const DELIM = {
  state: "<|reserved_7|>",
  q: "<|reserved_8|>",
  opt: "<|reserved_9|>",
  opt_end: "<|reserved_10|>",
  decide: "<|reserved_11|>",
} as const;
const MARKER = "<|mask|>";

export const escapeSpecial = (t: string): string => t.replace(/<\|([A-Za-z0-9_]+)\|>/g, "<¦$1¦>");

export const optionCount = (q: NormalizedLocalQuestion): number =>
  q.type === "noul" ? 2 : q.type === "choice" ? Object.keys(q.criteria).length : q.criteria.length;

function renderOmniOptions(
  q: NormalizedLocalQuestion,
  noulDefault: { false?: string; true?: string } | null,
  audio: boolean,
): string[] {
  if (q.type === "choice") {
    const entries = Object.entries(q.criteria);
    if (audio) {
      return entries.map(([k, v], i) => `option_${String(i).padStart(3, "0")}: ${v == null || v === "" ? k : v}`);
    }
    return entries.map(([k, v]) => (v == null || v === "" ? k : `${k}: ${v}`));
  }
  if (q.type === "score") {
    return q.criteria.map((c, i) => `level ${i}: ${c}`);
  }
  if (audio) return ["false: no", "true: yes"];
  const crit = q.criteria || noulDefault || {};
  const f = crit.false;
  const t = crit.true;
  return [
    "false: " + (f != null && f !== "" ? f : "no, the statement does not hold"),
    "true: " + (t != null && t !== "" ? t : "yes, the statement holds"),
  ];
}

export interface OmniEncodedRow {
  ids: number[];
  markers: number[];
  truncated: boolean;
}

/** Encodes a `(state, question)` pair into `d1-omni-600M` token ids and `<|mask|>` marker offsets. */
export function omniEncode(
  tok: LocalTokenizerLike,
  state: DecisionText | null,
  q: NormalizedLocalQuestion,
  maxLen: number,
  noulDefault: { false?: string; true?: string } | null = null,
  audio = false,
  perOption = 24,
): OmniEncodedRow {
  const id = (s: string): number => {
    const ids = tok.encode(s, { add_special_tokens: false });
    if (ids.length !== 1) throw new Error(`not a single token: ${s}`);
    return ids[0]!;
  };
  const enc = (s: string): number[] => tok.encode(escapeSpecial(s), { add_special_tokens: false });
  const opts = renderOmniOptions(q, noulDefault, audio);
  const budget = Math.max(96, Math.min(opts.length * perOption + 32, Math.floor(maxLen / 2)));
  const per = Math.max(2, Math.floor((budget - 3 * opts.length) / opts.length));
  let question = [id(DELIM.q), ...enc(q.instructions)].slice(0, Math.max(16, budget));
  let markers: number[] = [];
  for (const text of opts) {
    markers.push(question.length + 1);
    question = question.concat([id(DELIM.opt), id(MARKER)], enc(" " + text).slice(0, per), [id(DELIM.opt_end)]);
  }
  question.push(id(DELIM.decide));
  const room = Math.max(0, maxLen - question.length - 2);
  const stateStr = state === null ? "" : typeof state === "string" ? state : pyDumps(state);
  const rawState = enc(stateStr);
  const truncated = rawState.length > room;
  const stateIds = [id(DELIM.state), ...rawState.slice(0, room)];
  const ids = [tok.bos_token_id ?? 1, ...stateIds, ...question].slice(0, maxLen);
  markers = markers.map((m) => m + 1 + stateIds.length);
  if (markers[markers.length - 1]! >= maxLen) {
    throw localError(-32602, "The question options do not fit in the model's context length");
  }
  return { ids, markers, truncated };
}

export function temperatureKey(q: NormalizedLocalQuestion): string {
  const k = optionCount(q);
  return `${q.type}:` + (k <= 2 ? "2" : k <= 5 ? "3-5" : k <= 10 ? "6-10" : "11+");
}

// ------------------------------------------------------------------ d1-3B

const FALLBACK_POOL = (() => {
  const out: string[] = [];
  for (let c = 65; c <= 90; c++) out.push(String.fromCharCode(c));
  for (let i = 0; i < 100; i++) out.push(String(i).padStart(2, "0"));
  for (let c = 97; c <= 122; c++) out.push(String.fromCharCode(c));
  for (let i = 0; i < 200; i++) out.push(`#${i}`);
  for (let a = 65; a <= 90; a++) {
    for (let b = 65; b <= 90; b++) out.push(String.fromCharCode(a) + String.fromCharCode(b));
  }
  return out;
})();

function optionCodes(labels: readonly string[]): string[] {
  const labs = labels.map((x) => String(x).trim());
  if (labs.length && labs.every((k) => k.length === 1 && /\p{L}/u.test(k))) return labs;
  if (labs.length <= 26) return labs.map((_, i) => String.fromCharCode(65 + i));
  return labs.map((_, i) => String(i).padStart(2, "0"));
}

function aliases(tok: LocalTokenizerLike, labels: readonly string[]): [string, number][] {
  const used = new Set<number>();
  const out: [string, number][] = [];
  const take = (raw: string): boolean => {
    const e = tok.encode(raw, { add_special_tokens: false });
    if (e.length !== 1 || used.has(e[0]!)) return false;
    out.push([raw, e[0]!]);
    used.add(e[0]!);
    return true;
  };
  for (const code of optionCodes(labels)) {
    if (take(code)) continue;
    if (!FALLBACK_POOL.some(take)) {
      throw localError(-32602, `No single-token alias left for ${labels.length} options`);
    }
  }
  return out;
}

function singleIds(tok: LocalTokenizerLike, texts: readonly string[]): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const t of texts) {
    const e = tok.encode(t, { add_special_tokens: false });
    if (e.length === 1 && !seen.has(e[0]!)) {
      out.push(e[0]!);
      seen.add(e[0]!);
    }
  }
  return out;
}

/** Token id groups read from the final-position logits of `d1-3B`. */
export function readoutIds3b(tok: LocalTokenizerLike, q: NormalizedLocalQuestion): number[][] {
  if (q.type === "noul") {
    return [singleIds(tok, ["yes", "Yes", "YES"]), singleIds(tok, ["no", "No", "NO"])];
  }
  if (q.type === "score") {
    return q.criteria.map((_, i) => singleIds(tok, [String(i)]));
  }
  return aliases(tok, Object.keys(q.criteria)).map(([code, tid]) => [
    tid,
    ...singleIds(tok, [` ${code}`]).filter((i) => i !== tid),
  ]);
}

/** Escapes `<image>` and `<|...|>` control tokens in caller text before building a `d1-3B` prompt. */
const escape3b = (t: string): string => escapeSpecial(t).replace(/<image>/g, "<¦image¦>");

function questionBlock3b(tok: LocalTokenizerLike, q: NormalizedLocalQuestion): string {
  const instructions = escape3b(q.instructions);
  if (q.type === "choice") {
    const labels = Object.keys(q.criteria);
    const codes = aliases(tok, labels);
    const lines = labels
      .map((lab, i) => `${codes[i]![0]} ${escape3b(q.criteria[lab] || lab.replace(/_/g, " "))}`)
      .join("\n");
    return `${instructions}\n\nOptions:\n${lines}\n\nReply with the option code only.`;
  }
  if (q.type === "noul") {
    const extra = q.criteria
      ? `${q.criteria.true ? `\nYes: ${escape3b(q.criteria.true)}` : ""}${q.criteria.false ? `\nNo: ${escape3b(q.criteria.false)}` : ""}`
      : "";
    return `${instructions}${extra}\n\nReply with yes or no only.`;
  }
  const legend = q.criteria.map((name, i) => `${i} ${escape3b(name)}`).join("\n");
  return `${instructions}\n\n${legend}\n\nReply with a single digit 0-${q.criteria.length - 1} only.`;
}

/** Renders a chat-formatted prompt string for `d1-3B`. */
export function render3b(
  tok: LocalTokenizerLike,
  state: DecisionText | null,
  q: NormalizedLocalQuestion,
  imageMarkup = "",
): string {
  const bos = "<|startoftext|>";
  let body = "";
  if (state !== null && state !== undefined) {
    const raw = typeof state === "string" ? state : JSON.stringify(state, null, 2);
    body = `${escape3b(raw)}\n\n\nQUESTION:\n`;
  }
  return `${bos}<|im_start|>user\n${imageMarkup}${body}${questionBlock3b(tok, q)}<|im_end|>\n<|im_start|>assistant\n`;
}

// ------------------------------------------------------------------ softmax & answers

export function softmax(z: readonly number[]): number[] {
  const m = Math.max(...z);
  const e = z.map((v) => Math.exp(v - m));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / s);
}

/** Converts option probabilities (`[p(true), p(false)]` for `noul`) into an `acp-web` decision answer. */
export function buildDecisionAnswer(
  q: NormalizedLocalQuestion,
  probs: readonly number[],
): NoulAnswer | ChoiceAnswer | ScoreAnswer {
  if (q.type === "noul") {
    const pTrue = probs[0] ?? 0;
    const pFalse = probs[1] ?? 1 - pTrue;
    return { type: "noul", noul: pTrue, confidence: Math.max(pTrue, pFalse) };
  }
  let best = 0;
  for (let i = 1; i < probs.length; i++) {
    if (probs[i]! > probs[best]!) best = i;
  }
  if (q.type === "choice") {
    const names = Object.keys(q.criteria);
    return {
      type: "choice",
      choice: names[best]!,
      confidence: probs[best]!,
      probabilities: Object.fromEntries(names.map((n, i) => [n, probs[i]!])),
    };
  }
  return {
    type: "score",
    score: probs.reduce((a, p, i) => a + i * p, 0),
    confidence: probs[best]!,
    probabilities: Object.fromEntries(probs.map((p, i) => [String(i), p])),
    legend: Object.fromEntries(q.criteria.map((c, i) => [String(i), c])),
  };
}
