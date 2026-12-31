/**
 * Decision models over ACP, as an extension: small, fast models that answer typed questions about a
 * state with probabilities and values instead of prose (https://openrouter.ai/docs/guides/features/decisions).
 *
 * ACP has nothing for them. An agent that answers such questions says so with
 * `capabilities._meta["io.github.phil65/decisions"]`, and takes these requests. They belong to no session:
 * nothing of them is in a conversation.
 *
 * - `_io.github.phil65/decisions/create`: parameters and result are the body and the answer of OpenRouter's
 *   `POST /decisions`, passed on as they are, except that `model` may be left out (the agent's default).
 *   `$/cancel_request` withdraws it.
 * - `_io.github.phil65/decisions/models` (`{}` → `{ models }`), if the capability has `models`: the models to ask.
 *
 * Three answer them: the BYOK agent (OpenRouter with the user's key), `acp-web bridge` for any
 * local agent (with `OPENROUTER_API_KEY` in its environment), and agents that implement it themselves.
 */
import { apiError } from "./api-error.js";
import { parseModelList, type ModelInfo } from "./models.js";
import { REQUEST_CANCELLED, type FetchLike, type Meta } from "./protocol.js";

/** The key in `capabilities._meta` of an agent that takes {@link DECISIONS_METHOD}. */
export const DECISIONS_CAPABILITY = "io.github.phil65/decisions";
export const DECISIONS_METHOD = "_io.github.phil65/decisions/create";
export const DECISION_MODELS_METHOD = "_io.github.phil65/decisions/models";

/**
 * Answers judgments, about images too. Value questions need one that takes them, such as `liquid/d1.2`
 * (Liquid's refuse some requests for their rate limit: 7 of 60 on 2026-12-30, this one none).
 */
export const DEFAULT_DECISION_MODEL = "~typesafe/jev-latest";

/** A text, or guidance as JSON. */
export type DecisionText = string | { readonly [key: string]: unknown } | readonly unknown[];

/** Is the statement true? */
export interface NoulQuestion {
  type: "noul" | "predicate";
  instructions?: DecisionText | null;
  criteria?: { readonly true?: DecisionText | null; readonly false?: DecisionText | null };
}

/** Which of these? `multi_choice`: all that apply, possibly none. */
export interface ChoiceQuestion {
  type: "choice" | "multi_choice";
  instructions?: DecisionText | null;
  /** Each option with what it means. */
  criteria: { readonly [option: string]: DecisionText | null };
}

/** Where on this scale? */
export interface ScoreQuestion {
  type: "score";
  instructions?: DecisionText | null;
  /** The levels, lowest first. */
  criteria: readonly DecisionText[];
}

/** Where in the image? */
export interface BoxQuestion {
  type: "box";
  instructions: DecisionText;
}

/** Settings of all value questions. Which of them a model takes depends on it. */
export interface ValueSettings {
  /** What the value is in, e.g. `USD`. */
  readonly unit?: string;
  /** `value` is `null` when it is more probable than this that the state doesn't have it. Default 0.5. */
  readonly null_threshold?: number;
}

export interface NumberSettings extends ValueSettings {
  readonly integer?: boolean;
  readonly decimals?: number;
}

/** The range to spread a guess over: numbers, or ISO dates. */
export interface EstimateSettings extends ValueSettings {
  readonly min: number | string;
  readonly max: number | string;
  readonly step?: number | "month" | "year";
  readonly scale?: "linear" | "log";
}

export interface ForecastSettings extends EstimateSettings {
  /** How many steps. */
  readonly horizon: number;
  readonly interval: "step" | "minute" | "hour" | "day" | "week" | "month" | "quarter" | "year";
}

/** A value that the state has. `instructions` says which one. */
export interface ExtractQuestion {
  type: "extract_text" | "extract_date" | "extract_time" | "extract_datetime";
  instructions?: string;
  criteria?: ValueSettings;
}

/** A duration is a number in `criteria.unit`. */
export interface ExtractNumberQuestion {
  type: "extract_number" | "extract_duration";
  instructions?: string;
  criteria?: NumberSettings;
}

/** Every such value that the state has. */
export interface MultiExtractQuestion {
  type: "multi_extract_text" | "multi_extract_date";
  instructions?: string;
  criteria?: ValueSettings;
}

export interface MultiExtractNumberQuestion {
  type: "multi_extract_number";
  instructions?: string;
  criteria?: NumberSettings;
}

/** A number or date that the state doesn't tell, as a distribution. */
export interface EstimateQuestion {
  type: "extract_estimate";
  instructions?: string;
  criteria: EstimateSettings;
}

/** How a number or date goes on: an estimate for each step. */
export interface ForecastQuestion {
  type: "extract_forecast";
  instructions?: string;
  criteria: ForecastSettings;
}

/** Is it true, which one, how much, where: every decision model answers most of these. */
export type JudgmentQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion | BoxQuestion;
/** Values: only some models answer these (`DecisionModelInfo.answers`). */
export type ValueQuestion =
  | ExtractQuestion
  | ExtractNumberQuestion
  | MultiExtractQuestion
  | MultiExtractNumberQuestion
  | EstimateQuestion
  | ForecastQuestion;
export type DecisionQuestion = JudgmentQuestion | ValueQuestion;
export type DecisionQuestions = { readonly [name: string]: DecisionQuestion };

/** An excerpt of the state that speaks for an answer, from providers that name them. */
export interface DecisionEvidence {
  start: number;
  end: number;
  text: string;
  score: number;
  sources: { start: number; end: number; message?: number; block?: number; path?: (string | number)[] }[];
  native_sources?: {
    message: number;
    block: number | null;
    start?: number;
    end?: number;
    path?: (string | number)[];
  }[];
}

export interface NoulAnswer {
  type: "noul";
  /** How probable it is that the statement is true, 0 to 1. */
  noul: number;
  confidence?: number;
  evidence?: DecisionEvidence[];
}

export interface ChoiceAnswer<Option extends string = string> {
  type: "choice";
  choice: Option;
  /** By option; together 1. */
  probabilities?: Partial<Record<Option, number>>;
  confidence?: number;
  evidence?: DecisionEvidence[];
}

export interface MultiChoiceAnswer<Option extends string = string> {
  type: "multi_choice";
  choices: Option[];
  /** By option, each judged on its own. */
  probabilities?: Partial<Record<Option, number>>;
  confidence?: number;
}

export interface ScoreAnswer {
  type: "score";
  /** The expected level, 0 to the number of levels - 1, with fractions. */
  score: number;
  /** By level (`"0"`, `"1"`, …). */
  probabilities?: Record<string, number>;
  legend?: Record<string, unknown>;
  confidence?: number;
  evidence?: DecisionEvidence[];
}

export interface BoxAnswer {
  type: "box";
  /** Fractions of the image. */
  box: { top: number; bottom: number; left: number; right: number };
  confidence?: number;
}

interface ValueAnswerBase {
  confidence?: number;
  /** How probable it is that the state doesn't have the value. */
  p_null?: number;
  /** Where it was read. */
  source?: "state" | "image" | "document";
  spell_confidence?: number;
}

export interface ExtractAnswer<Type extends string, Value> extends ValueAnswerBase {
  type: Type;
  /** Dates and times as ISO text. `null`: the state doesn't have it. */
  value: Value | null;
  /** The best value, also when `value` is `null`. */
  guess?: Value;
  /** Start and end in the text of the state. */
  span?: number[];
  /** Of an `extract_duration`. */
  unit?: string;
}

export interface MultiExtractAnswer<Type extends string, Value> extends ValueAnswerBase {
  type: Type;
  value: Value[] | null;
  guess?: Value[];
  /** Start and end of each value in the text of the state. */
  spans?: (number[] | null)[];
  confidences?: number[];
}

/** A distribution over numbers, or over ISO dates. */
export interface DecisionDistribution {
  value: number | string | null;
  mean?: number | string;
  median?: number | string;
  p10?: number | string;
  p90?: number | string;
  /** How probable a value below `min` or above `max` is. */
  p_below?: number;
  p_above?: number;
  quantiles?: (number | string)[];
}

export interface EstimateAnswer extends ValueAnswerBase, DecisionDistribution {
  type: "extract_estimate";
  guess?: number | string;
}

/** The lists have an entry for each step; `steps` has the distributions. */
export interface ForecastAnswer extends ValueAnswerBase {
  type: "extract_forecast";
  value: (number | string)[] | null;
  guess?: (number | string)[];
  mean?: (number | string)[];
  median?: (number | string)[];
  p10?: (number | string)[];
  p90?: (number | string)[];
  steps?: DecisionDistribution[];
}

interface ValueAnswers {
  extract_text: ExtractAnswer<"extract_text", string>;
  extract_number: ExtractAnswer<"extract_number", number>;
  extract_date: ExtractAnswer<"extract_date", string>;
  extract_time: ExtractAnswer<"extract_time", string>;
  extract_datetime: ExtractAnswer<"extract_datetime", string>;
  extract_duration: ExtractAnswer<"extract_duration", number>;
  extract_estimate: EstimateAnswer;
  extract_forecast: ForecastAnswer;
  multi_extract_text: MultiExtractAnswer<"multi_extract_text", string>;
  multi_extract_number: MultiExtractAnswer<"multi_extract_number", number>;
  multi_extract_date: MultiExtractAnswer<"multi_extract_date", string>;
}

/** The model declined this question. That is not a "no". */
export interface RefusalAnswer {
  type: "refusal";
}

type OptionOf<Q> = Q extends { criteria: infer C } ? `${Exclude<keyof C, symbol>}` : string;

/** What a question may be answered with; for one whose type is only known at runtime, any answer. */
export type DecisionAnswerTo<Q extends DecisionQuestion> =
  | RefusalAnswer
  | (Q extends NoulQuestion
      ? NoulAnswer
      : Q extends ChoiceQuestion
        ? Q["type"] extends "choice"
          ? ChoiceAnswer<OptionOf<Q>>
          : Q["type"] extends "multi_choice"
            ? MultiChoiceAnswer<OptionOf<Q>>
            : ChoiceAnswer<OptionOf<Q>> | MultiChoiceAnswer<OptionOf<Q>>
        : Q extends ScoreQuestion
          ? ScoreAnswer
          : Q extends BoxQuestion
            ? BoxAnswer
            : Q extends ValueQuestion
              ? ValueAnswers[Q["type"]]
              : never);

export type DecisionAnswer = DecisionAnswerTo<DecisionQuestion>;

export interface DecisionRequest<Q extends DecisionQuestions = DecisionQuestions> {
  /** Default: the agent's. */
  model?: string;
  /** What the questions are about: a text, or data. */
  state?: DecisionText;
  /** By a name of your own (`A-Za-z0-9_-`, up to 64 characters), which the answers have too. */
  questions: Q;
  /**
   * Files by a name of your own, which `state` or a question then mentions. The judgments take PNG and JPEG
   * (also as an `image_url` part in a `state` that is a list), value questions WebP and PDF too.
   */
  assets?: Record<string, DecisionAsset>;
  /** `YYYY-MM-DD`: what dates without a year are read by. Not every provider takes it. */
  reference_date?: string;
  /** OpenRouter's provider routing: https://openrouter.ai/docs/guides/routing/provider-selection */
  provider?: Record<string, unknown>;
  /** For OpenRouter's logs. */
  session_id?: string;
  trace?: Record<string, unknown>;
  user?: string;
  _meta?: Meta | null;
}

export interface DecisionAsset {
  type?: "image" | "document";
  format: "png" | "jpg" | "jpeg" | "webp" | "pdf";
  data_base64: string;
}

export interface DecisionUsage {
  input_tokens: number;
  output_tokens: number;
  /** In USD, from a backend that reports it. */
  cost?: number;
  state_tokens?: number;
  image_tokens?: number;
  schema_tokens?: number;
  passes?: number;
  [field: string]: unknown;
}

export interface DecisionResponse<Q extends DecisionQuestions = DecisionQuestions> {
  /** The model that answered. */
  model: string;
  answers: { [Name in keyof Q]: DecisionAnswerTo<Q[Name]> };
  usage?: DecisionUsage;
  id?: string;
  provider?: string;
  /** The state was too long for the model. */
  truncated?: boolean;
  /** The text that `span` counts in, when asked for with `provider.options`. */
  state_text?: string | null;
  /** Sources for all answers together, from providers that name them. */
  annotations?: { type: "url_citation"; url_citation: { url: string; title?: string; content?: string } }[];
  _meta?: Meta | null;
}

/** A model for `decide()`. Its `inputModalities` tell whether it sees images. */
export interface DecisionModelInfo extends ModelInfo {
  /** The kinds of questions it answers. The exact types depend on its provider; an error names them. */
  answers: ("judgments" | "values")[];
}

/** An API with OpenRouter's `POST /decisions`. */
export interface DecisionBackend {
  apiKey: string;
  /** Default `https://openrouter.ai/api/v1`. */
  baseUrl?: string;
  /** For requests that name no model. Default {@link DEFAULT_DECISION_MODEL}. */
  model?: string;
  /** Default of the bridge: those that name acp-web in OpenRouter's activity list. */
  headers?: Record<string, string>;
  fetch?: FetchLike;
}

/**
 * Anything that answers {@link DecisionRequest}s: OpenRouter over HTTP
 * ({@link createOpenRouterDecisionProvider}), an in-browser WebGPU model (`acp-web/decisions/local`),
 * or your own backend. Can be passed independently of the agent transport to `AcpClient`,
 * `ByokAcpAgent`, `startAcpBridge`, or `mountAcpChat`.
 */
export interface DecisionProvider {
  decide<const Q extends DecisionQuestions>(
    request: DecisionRequest<Q>,
    options?: { signal?: AbortSignal },
  ): Promise<DecisionResponse<Q>>;
  models?(options?: { signal?: AbortSignal }): Promise<DecisionModelInfo[]>;
  dispose?(): void | Promise<void>;
}

/** Either a {@link DecisionProvider} or an OpenRouter {@link DecisionBackend} config. */
export type DecisionSource = DecisionProvider | DecisionBackend;

/** Whether `value` is a {@link DecisionProvider} (has a `decide` method). */
export const isDecisionProvider = (value: unknown): value is DecisionProvider =>
  isRecord(value) && typeof value.decide === "function";

/** Wraps an OpenRouter {@link DecisionBackend} config as a {@link DecisionProvider}. */
export function createOpenRouterDecisionProvider(backend: DecisionBackend): DecisionProvider {
  return {
    decide<const Q extends DecisionQuestions>(
      request: DecisionRequest<Q>,
      { signal }: { signal?: AbortSignal } = {},
    ): Promise<DecisionResponse<Q>> {
      return requestDecisions(backend, request, signal) as Promise<DecisionResponse<Q>>;
    },
    models({ signal }: { signal?: AbortSignal } = {}): Promise<DecisionModelInfo[]> {
      return fetchDecisionModels(backend, signal);
    },
  };
}

/** Normalizes a {@link DecisionSource} to a {@link DecisionProvider}. */
export function toDecisionProvider(source: DecisionSource): DecisionProvider {
  return isDecisionProvider(source) ? source : createOpenRouterDecisionProvider(source);
}

/** Where models answer value questions, in the `endpoints` of a model list. */
const VALUES_ENDPOINT = "/api/alpha/extractions";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function failure(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** `fetch` at the backend; an error has the JSON-RPC `code` to answer with. */
async function ask(backend: DecisionBackend, path: string, init: RequestInit): Promise<unknown> {
  const send = backend.fetch ?? ((input, options) => globalThis.fetch(input, options));
  const baseUrl = (backend.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const headers: Record<string, string> = {
    ...(init.body ? { "content-type": "application/json" } : {}),
    ...(backend.apiKey ? { authorization: `Bearer ${backend.apiKey}` } : {}),
  };
  // The caller's headers win, whatever their case ("Authorization" replaces "authorization")
  for (const name of Object.keys(backend.headers ?? {})) delete headers[name.toLowerCase()];
  try {
    const response = await send(`${baseUrl}${path}`, { ...init, headers: { ...headers, ...backend.headers } });
    if (response.ok) return await response.json();
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => null);
    const metadata = isRecord(body) && isRecord(body.error) ? body.error.metadata : undefined;
    const accepted = isRecord(metadata) ? metadata.accepted_question_types : undefined;
    const error = await apiError("Decisions API error", response);
    throw accepted ? Object.assign(error, { data: { accepted_question_types: accepted } }) : error;
  } catch (err) {
    if (init.signal?.aborted) throw failure(REQUEST_CANCELLED, "Request withdrawn");
    throw err;
  }
}

/** Validates the parameters of a {@link DECISIONS_METHOD} request. Throws with JSON-RPC `-32602` on invalid input. */
export function validateDecisionParams(params: unknown): DecisionRequest {
  if (!isRecord(params) || !isRecord(params.questions) || Object.keys(params.questions).length === 0) {
    throw failure(-32602, "Invalid params: `questions` must be an object with at least one question");
  }
  if (params.model != null && typeof params.model !== "string") {
    throw failure(-32602, "Invalid params: `model` must be a string");
  }
  return params as unknown as DecisionRequest;
}

/**
 * Sends the parameters of a {@link DECISIONS_METHOD} request to the backend. Errors have the JSON-RPC
 * `code` to answer with: `-32602` for parameters without questions, `-32800` when `signal` aborted it,
 * `-32000` without an API key, and those of a failed model request (`-32000 - status`, or
 * `QUOTA_EXCEEDED`). For a type of question that the model doesn't take, `data.accepted_question_types`
 * has those it does.
 */
export async function requestDecisions(
  backend: DecisionBackend,
  params: unknown,
  signal?: AbortSignal,
): Promise<DecisionResponse> {
  const valid = validateDecisionParams(params);
  if (!backend.apiKey) throw failure(-32000, "Authentication required: no API key for decision models.");
  const { _meta, model, ...body } = valid;
  const request = { ...body, model: model || backend.model || DEFAULT_DECISION_MODEL };
  const result = await ask(backend, "/decisions", { method: "POST", body: JSON.stringify(request), signal });
  if (!isRecord(result) || !isRecord(result.answers)) {
    throw failure(-32603, "Decisions API error: the response has no answers");
  }
  return result as unknown as DecisionResponse;
}

/** The backend's decision models, those for judgments first. OpenRouter tells them without a key. */
export async function fetchDecisionModels(
  backend: DecisionBackend,
  signal?: AbortSignal,
): Promise<DecisionModelInfo[]> {
  // The first list lacks chat models that also take value questions
  const [decisions, values] = await Promise.all(
    ["output_modalities=decisions", `endpoints=${VALUES_ENDPOINT}`].map(async (query) =>
      parseModelList(await ask(backend, `/models?${query}`, { method: "GET", signal })),
    ),
  );
  const models = new Map([...decisions!, ...values!].map((model) => [model.id, model]));
  const answers = (model: ModelInfo): DecisionModelInfo["answers"] => [
    ...(model.endpoints?.includes("/api/v1/decisions") ? ["judgments" as const] : []),
    ...(model.endpoints?.includes(VALUES_ENDPOINT) ? ["values" as const] : []),
  ];
  return [...models.values()].map((model) => ({ ...model, answers: answers(model) }));
}

export const isDecisionsMethod = (method: unknown): boolean =>
  method === DECISIONS_METHOD || method === DECISION_MODELS_METHOD;

/** The result of a request whose method {@link isDecisionsMethod}. */
export async function answerDecisionsMethod(
  source: DecisionSource,
  method: string,
  params: unknown,
  signal?: AbortSignal,
): Promise<DecisionResponse | { models: DecisionModelInfo[] }> {
  if (isDecisionProvider(source)) {
    if (signal?.aborted) throw failure(REQUEST_CANCELLED, "Request withdrawn");
    if (method === DECISION_MODELS_METHOD) {
      if (!source.models) throw failure(-32601, "The decision provider does not list models");
      try {
        const models = await source.models({ signal });
        if (signal?.aborted) throw failure(REQUEST_CANCELLED, "Request withdrawn");
        return { models };
      } catch (err) {
        if (signal?.aborted) throw failure(REQUEST_CANCELLED, "Request withdrawn");
        throw err;
      }
    }
    const valid = validateDecisionParams(params);
    try {
      const result = await source.decide(valid, { signal });
      if (signal?.aborted) throw failure(REQUEST_CANCELLED, "Request withdrawn");
      if (!isRecord(result) || !isRecord(result.answers)) {
        throw failure(-32603, "Decisions API error: the response has no answers");
      }
      return result;
    } catch (err) {
      if (signal?.aborted) throw failure(REQUEST_CANCELLED, "Request withdrawn");
      throw err;
    }
  }
  if (method === DECISION_MODELS_METHOD) return { models: await fetchDecisionModels(source, signal) };
  return requestDecisions(source, params, signal);
}
