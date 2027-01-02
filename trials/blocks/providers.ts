/** Blocks that take providers and are one: they stack, and go wherever a `DecisionProvider` does. */
import type {
  DecisionAnswer,
  DecisionProvider,
  DecisionQuestion,
  DecisionQuestions,
  DecisionRequest,
  DecisionResponse,
  DecisionUsage,
} from "../../src/decisions.js";
import { agreementOf, certaintyOf, pooled } from "./agree.js";

type Answers = { readonly [question: string]: DecisionAnswer };
type Options = { signal?: AbortSignal };
/** What blocks add to a response. */
export interface Extra {
  /** By question, 0 to 1. Left out where there was nothing to compare. */
  agreement?: { readonly [question: string]: number };
  /** The answers of each, by its name. */
  by?: { readonly [name: string]: Answers };
  /** Who gave none, and why. */
  failed?: { readonly [name: string]: string };
  /** By question: which step of a cascade gave its answer, from 0. */
  step?: { readonly [question: string]: number };
}
export interface Block extends DecisionProvider {
  decide<const Q extends DecisionQuestions>(
    request: DecisionRequest<Q>,
    options?: Options,
  ): Promise<DecisionResponse<Q> & Extra>;
}

type Loose = (request: DecisionRequest, options?: Options) => Promise<DecisionResponse & Extra>;
/** The answers of a block have the types of its questions, but what it does goes by names it only knows at runtime. */
const block = (decide: Loose): Block => ({ decide: decide as unknown as Block["decide"] });
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function usageOf(all: readonly DecisionResponse[]): DecisionUsage {
  const total = (field: "input_tokens" | "output_tokens" | "cost") =>
    all.reduce((sum, { usage }) => sum + (usage?.[field] ?? 0), 0);
  return { input_tokens: total("input_tokens"), output_tokens: total("output_tokens"), cost: total("cost") };
}

/** Always this model. */
export const withModel = (provider: DecisionProvider, model: string): Block =>
  block((request, options) => provider.decide({ ...request, model }, options));

/** Counts what goes through it. */
export function metered(provider: DecisionProvider): Block & { spent: { calls: number; cost: number; ms: number } } {
  const spent = { calls: 0, cost: 0, ms: 0 };
  const counted = block(async (request, options) => {
    const start = performance.now();
    spent.calls++;
    try {
      const response = await provider.decide(request, options);
      spent.cost += response.usage?.cost ?? 0;
      return response;
    } finally {
      spent.ms += performance.now() - start;
    }
  });
  return { ...counted, spent };
}

/** Asks all at once. One that fails is left out; `agreement` says how near the others are to each other. */
export const panel = (members: { readonly [name: string]: DecisionProvider }): Block =>
  block(async (request, options) => {
    const names = Object.keys(members);
    const settled = await Promise.allSettled(names.map((name) => members[name]!.decide(request, options)));
    const given = settled.flatMap((one, at) =>
      one.status === "fulfilled" ? [{ name: names[at]!, response: one.value as DecisionResponse & Extra }] : [],
    );
    const failed = Object.fromEntries(
      settled.flatMap((one, at) => (one.status === "rejected" ? [[names[at]!, messageOf(one.reason)]] : [])),
    );
    if (!given.length) throw (settled[0] as PromiseRejectedResult).reason;
    const answers: Record<string, DecisionAnswer> = {};
    const agreement: Record<string, number> = {};
    for (const [name, question] of Object.entries(request.questions)) {
      const all = given.flatMap(({ response }) => response.answers[name] ?? []);
      answers[name] = pooled(question, all);
      const agreed = agreementOf(question, all);
      if (agreed !== undefined) agreement[name] = agreed;
    }
    const by = Object.fromEntries(given.map(({ name, response }) => [name, response.answers]));
    const model = given.map(({ response }) => response.model).join(" + ");
    return { model, answers, agreement, by, failed, usage: usageOf(given.map(({ response }) => response)) };
  });

const YES = "the statement is true";
const NO = "the statement is false";

/** The same question the other way round: nothing of its meaning changes, only the order of what there is to pick from. */
function turned(question: DecisionQuestion): DecisionQuestion {
  if (question.type === "choice" || question.type === "multi_choice")
    return { ...question, criteria: Object.fromEntries(Object.entries(question.criteria).reverse()) };
  if (question.type === "score") return { ...question, criteria: [...question.criteria].reverse() };
  if (question.type !== "noul" && question.type !== "predicate") return question;
  const { instructions, criteria } = question;
  const meaning = (key: "true" | "false", otherwise: string) => criteria?.[key] ?? otherwise;
  return { type: "choice", instructions, criteria: { no: meaning("false", NO), yes: meaning("true", YES) } };
}

function turnedBack(question: DecisionQuestion, answer: DecisionAnswer): DecisionAnswer {
  if (question.type === "score" && answer.type === "score") {
    const top = question.criteria.length - 1;
    const back = Object.entries(answer.probabilities ?? {}).map(([level, p]) => [String(top - Number(level)), p]);
    const probabilities = answer.probabilities && Object.fromEntries(back);
    return { type: "score", score: top - answer.score, ...(probabilities && { probabilities }) };
  }
  if ((question.type !== "noul" && question.type !== "predicate") || answer.type !== "choice") return answer;
  const given = answer.probabilities as Record<string, number> | undefined;
  return { type: "noul", noul: given?.yes ?? (answer.choice === "yes" ? 1 : 0) };
}

export const reversed = (provider: DecisionProvider): Block =>
  block(async (request, options) => {
    const entries = Object.entries(request.questions);
    const questions = Object.fromEntries(entries.map(([name, one]) => [name, turned(one)]));
    const response = await provider.decide({ ...request, questions }, options);
    const answers = entries.map(([name, one]) => [name, turnedBack(one, response.answers[name]!)]);
    return { ...response, answers: Object.fromEntries(answers) };
  });

/** One model, asked both ways round: does it stay with its answer? Twice the calls, one provider. */
export const steady = (provider: DecisionProvider): Block => panel({ asked: provider, reversed: reversed(provider) });

/** The cheap one first. The next is only asked what the one before wasn't sure of, or a panel didn't agree on. */
export const cascade = (steps: readonly DecisionProvider[], { sure = 0.8 }: { sure?: number } = {}): Block =>
  block(async (request, options) => {
    const answers: Record<string, DecisionAnswer> = {};
    const step: Record<string, number> = {};
    const agreement: Record<string, number> = {};
    const all: DecisionResponse[] = [];
    const failed: Record<string, string> = {};
    let open = Object.entries(request.questions);
    for (const [at, provider] of steps.entries()) {
      if (!open.length) break;
      try {
        const response: DecisionResponse & Extra = await provider.decide(
          { ...request, questions: Object.fromEntries(open) },
          options,
        );
        all.push(response);
        open = open.filter(([name]) => {
          const answer = response.answers[name]!;
          if (answer.type === "refusal" && answers[name]) return true;
          answers[name] = answer;
          step[name] = at;
          const agreed = response.agreement?.[name];
          if (agreed !== undefined) agreement[name] = agreed;
          return Math.min(certaintyOf(answer) ?? 0, agreed ?? 1) < sure;
        });
      } catch (error) {
        // What an earlier one said is still better than nothing
        if (options?.signal?.aborted || (at === steps.length - 1 && !all.length)) throw error;
        failed[`step ${at}`] = messageOf(error);
      }
    }
    return { model: all.map(({ model }) => model).join(" > "), answers, step, agreement, failed, usage: usageOf(all) };
  });

const logit = (p: number) =>
  Math.log(Math.min(Math.max(p, 1e-4), 1 - 1e-4) / (1 - Math.min(Math.max(p, 1e-4), 1 - 1e-4)));
const chance = (x: number) => 1 / (1 + Math.exp(-x));
export interface Curve {
  slope: number;
  shift: number;
}

/** What a model's 0.7 comes to, learned from examples whose truth is known (Platt's way). Held near "as it says" for few. */
export function curveOf(examples: readonly { p: number; truth: boolean }[]): Curve {
  let [slope, shift] = [1, 0];
  for (let turn = 0; turn < 3000; turn++) {
    let [a, b] = [(slope - 1) * 0.5, shift * 0.5];
    for (const { p, truth } of examples) {
      const off = chance(slope * logit(p) + shift) - Number(truth);
      a += off * logit(p);
      b += off;
    }
    slope -= (0.2 * a) / (examples.length * 4 + 1);
    shift -= (0.2 * b) / (examples.length + 1);
  }
  return { slope, shift };
}

/** Statements (`noul`) by the name of their question, put right by its curve: then models can be compared, and thresholds kept. */
export const calibrated = (provider: DecisionProvider, curves: { readonly [question: string]: Curve }): Block =>
  block(async (request, options) => {
    const response = await provider.decide(request, options);
    const answers = Object.entries(response.answers).map(([name, answer]) => {
      const curve = curves[name];
      if (!curve || answer.type !== "noul") return [name, answer];
      return [name, { ...answer, noul: chance(curve.slope * logit(answer.noul) + curve.shift) }];
    });
    return { ...response, answers: Object.fromEntries(answers) };
  });
