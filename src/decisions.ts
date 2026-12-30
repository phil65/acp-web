/**
 * Decision models over ACP, as an extension: small, fast models that answer typed questions about a
 * state with probabilities instead of prose (https://openrouter.ai/docs/guides/features/decisions).
 *
 * ACP has nothing for them. An agent that answers such questions says so with
 * `capabilities._meta["io.github.phil65/decisions"]`, and takes the request
 * `_io.github.phil65/decisions/create`. It belongs to no session: nothing of it is in a conversation.
 * Parameters and result are the body and the answer of OpenRouter's `POST /decisions`, except that
 * `model` may be left out (the agent's default). `$/cancel_request` withdraws it.
 *
 * Three answer it: the BYOK agent (OpenRouter with the user's key), `acp-web bridge --decisions` for
 * any local agent, and agents that implement it themselves.
 */
import { apiError } from "./api-error.js";
import { REQUEST_CANCELLED, type FetchLike, type Meta } from "./protocol.js";

/** The key in `capabilities._meta` of an agent that takes {@link DECISIONS_METHOD}. */
export const DECISIONS_CAPABILITY = "io.github.phil65/decisions";
export const DECISIONS_METHOD = "_io.github.phil65/decisions/create";

/** For judgments (`noul`, `choice`, `score`). Value questions (`extract_*`) need a model that takes them, such as `liquid/d1.2`. */
export const DEFAULT_DECISION_MODEL = "~liquid/d1-latest";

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

/** A value from the state; few models take these. The settings in `criteria` are those of the API. */
export interface ValueQuestion {
  type:
    | `extract_${"text" | "number" | "date" | "time" | "datetime" | "duration" | "estimate" | "forecast"}`
    | `multi_extract_${"text" | "number" | "date"}`;
  instructions?: DecisionText | null;
  criteria?: { readonly [setting: string]: unknown };
}

export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion | BoxQuestion | ValueQuestion;
export type DecisionQuestions = { readonly [name: string]: DecisionQuestion };

export interface NoulAnswer {
  type: "noul";
  /** How probable it is that the statement is true, 0 to 1. */
  noul: number;
  confidence?: number;
}

export interface ChoiceAnswer<Option extends string = string> {
  type: "choice";
  choice: Option;
  /** By option; together 1. */
  probabilities?: Partial<Record<Option, number>>;
  confidence?: number;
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
}

export interface BoxAnswer {
  type: "box";
  /** Fractions of the image. */
  box: { top: number; bottom: number; left: number; right: number };
  confidence?: number;
}

/** The answer to a {@link ValueQuestion}; its further fields depend on the type. */
export interface ValueAnswer {
  type: ValueQuestion["type"];
  /** `null`: it isn't in the state. */
  value?: unknown;
  confidence?: number;
  p_null?: number;
  [field: string]: unknown;
}

/** The model declined this question. That is not a "no". */
export interface RefusalAnswer {
  type: "refusal";
}

type OptionOf<Q> = Q extends { criteria: infer C } ? Extract<keyof C, string> : string;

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
            : ValueAnswer);

export type DecisionAnswer = DecisionAnswerTo<DecisionQuestion>;

export interface DecisionRequest<Q extends DecisionQuestions = DecisionQuestions> {
  /** Default: the agent's. */
  model?: string;
  /** What the questions are about: a text, or data. */
  state?: DecisionText;
  /** By a name of your own (`A-Za-z0-9_-`, up to 64 characters), which the answers have too. */
  questions: Q;
  /** Images and PDFs by reference, as the API takes them. */
  assets?: Record<string, unknown>;
  _meta?: Meta | null;
}

export interface DecisionResponse<Q extends DecisionQuestions = DecisionQuestions> {
  /** The model that answered. */
  model: string;
  answers: { [Name in keyof Q]: DecisionAnswerTo<Q[Name]> };
  /** `cost` in USD, from a backend that reports it. */
  usage?: { input_tokens?: number; output_tokens?: number; cost?: number; [field: string]: unknown };
  id?: string;
  provider?: string;
  _meta?: Meta | null;
}

/** An API with OpenRouter's `POST /decisions`. */
export interface DecisionBackend {
  apiKey: string;
  /** Default `https://openrouter.ai/api/v1`. */
  baseUrl?: string;
  /** For requests that name no model. Default {@link DEFAULT_DECISION_MODEL}. */
  model?: string;
  headers?: Record<string, string>;
  fetch?: FetchLike;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function failure(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Sends the parameters of a {@link DECISIONS_METHOD} request to the backend. Errors have the JSON-RPC
 * `code` to answer with: `-32602` for parameters without questions, `-32800` when `signal` aborted it,
 * `-32000` without an API key, and those of a failed model request (`-32000 - status`, or
 * `QUOTA_EXCEEDED`).
 */
export async function requestDecisions(
  backend: DecisionBackend,
  params: unknown,
  signal?: AbortSignal,
): Promise<DecisionResponse> {
  if (!isRecord(params) || !isRecord(params.questions) || Object.keys(params.questions).length === 0) {
    throw failure(-32602, "Invalid params: `questions` must be an object with at least one question");
  }
  if (params.model != null && typeof params.model !== "string") {
    throw failure(-32602, "Invalid params: `model` must be a string");
  }
  if (!backend.apiKey) throw failure(-32000, "Authentication required: no API key for decision models.");
  const { _meta, model, ...body } = params;
  const send = backend.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const baseUrl = (backend.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  try {
    const response = await send(`${baseUrl}/decisions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${backend.apiKey}`,
        ...backend.headers,
      },
      body: JSON.stringify({ ...body, model: model || backend.model || DEFAULT_DECISION_MODEL }),
      signal,
    });
    if (!response.ok) throw await apiError("Decisions API error", response);
    const result: unknown = await response.json();
    if (!isRecord(result) || !isRecord(result.answers)) {
      throw failure(-32603, "Decisions API error: the response has no answers");
    }
    return result as unknown as DecisionResponse;
  } catch (err) {
    if (signal?.aborted) throw failure(REQUEST_CANCELLED, "Request withdrawn");
    throw err;
  }
}
