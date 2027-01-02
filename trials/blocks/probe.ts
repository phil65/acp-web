/** What an answer depends on: a decision is a cheap function of its text, so ask it again with another text. */
import type {
  DecisionAnswer,
  DecisionProvider,
  DecisionQuestion,
  DecisionQuestions,
  DecisionText,
} from "../../src/decisions.js";
import { probabilitiesOf } from "./agree.js";

/** At most `most` at a time, in order. */
export async function each<T, R>(
  items: readonly T[],
  most: number,
  work: (item: T, at: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const one = async () => {
    while (next < items.length) {
      const at = next++;
      out[at] = await work(items[at]!, at);
    }
  };
  await Promise.all(Array.from({ length: Math.min(most, items.length) }, one));
  return out;
}

/** What the first answer said, as a number: how true, how much its option, how far up the scale. */
function stand(question: DecisionQuestion, first: DecisionAnswer, answer: DecisionAnswer): number | undefined {
  if (answer.type === "noul") return answer.noul;
  if (first.type === "choice" && answer.type === "choice") return probabilitiesOf(answer)?.[first.choice] ?? 0;
  if (question.type === "score" && answer.type === "score")
    return answer.score / Math.max(1, question.criteria.length - 1);
  return undefined;
}

export interface Effects {
  answers: { [question: string]: DecisionAnswer };
  /** By question, then by the name of the other text: how much it moved the answer, -1 to 1. For a choice: of the option first taken. */
  effects: { [question: string]: { [name: string]: number } };
}

/** The same questions about the text and about others made from it. One call each. */
export async function whatIf(
  provider: DecisionProvider,
  { state, questions }: { state: DecisionText; questions: DecisionQuestions },
  others: { readonly [name: string]: DecisionText },
  { atOnce = 8 }: { atOnce?: number } = {},
): Promise<Effects> {
  const names = Object.keys(others);
  const [first, ...rest] = await each([state, ...names.map((name) => others[name]!)], atOnce, async (one) => {
    const { answers } = await provider.decide({ state: one, questions });
    return answers as Effects["answers"];
  });
  const effects: Effects["effects"] = {};
  for (const [name, question] of Object.entries(questions)) {
    const before = stand(question, first![name]!, first![name]!);
    effects[name] = {};
    for (const [at, answers] of rest.entries()) {
      const after = stand(question, first![name]!, answers[name]!);
      if (before !== undefined && after !== undefined) effects[name][names[at]!] = after - before;
    }
  }
  return { answers: first!, effects };
}

export interface Part {
  text: string;
  /** How much of the answer goes when this part is taken out. Below 0: it spoke against it. */
  weight: number;
}

const sentences = (text: string) => text.match(/[^.!?\n]+(?:[.!?]+|\n|$)\s*/g)?.filter((one) => one.trim()) ?? [text];

/**
 * A reason from a model that gives none: the parts of the text an answer stands on, the heaviest first. It shows what the
 * answer hangs on, not what the model "thought": where two parts say the same, neither weighs much alone.
 */
export async function because(
  provider: DecisionProvider,
  request: { state: string; questions: DecisionQuestions },
  { split = sentences, atOnce }: { split?: (text: string) => string[]; atOnce?: number } = {},
): Promise<{ answers: Effects["answers"]; parts: { [question: string]: Part[] } }> {
  const all = split(request.state);
  const without = all.map((_, at) => [String(at), all.filter((_one, other) => other !== at).join("") || "(empty)"]);
  const { answers, effects } = await whatIf(provider, request, Object.fromEntries(without), { atOnce });
  const parts = Object.entries(effects).map(([name, moved]) => [
    name,
    all
      .map((text, at) => ({ text: text.trim(), weight: -(moved[at] ?? 0) }))
      .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)),
  ]);
  return { answers, parts: Object.fromEntries(parts) };
}

export type Rule = readonly [a: string, is: "implies" | "excludes" | "opposite", b: string];
export interface Checked {
  /** How true each claim is. */
  claims: { [name: string]: number };
  /** Rules the answers break, the worst first. `by`: how much of a probability too much or too little. */
  broken: { rule: Rule; by: number }[];
  /** The worst of them, 0 when all fits. */
  contradiction: number;
}

/** Claims that hang together, asked in one call: where they contradict each other, none of them is to be trusted. */
export async function check(
  provider: DecisionProvider,
  {
    state,
    claims,
    rules,
  }: { state: DecisionText; claims: { readonly [name: string]: string }; rules: readonly Rule[] },
): Promise<Checked> {
  const questions = Object.fromEntries(
    Object.entries(claims).map(([name, instructions]) => [name, { type: "noul" as const, instructions }]),
  );
  const { answers } = await provider.decide({ state, questions });
  const p = Object.fromEntries(
    Object.entries(answers).map(([name, one]) => [name, one.type === "noul" ? one.noul : 0.5]),
  );
  const broken = rules
    .map((rule) => {
      const [a, b] = [p[rule[0]] ?? 0.5, p[rule[2]] ?? 0.5];
      const by = rule[1] === "implies" ? a - b : rule[1] === "excludes" ? a + b - 1 : Math.abs(a + b - 1);
      return { rule, by: Math.max(0, by) };
    })
    .filter(({ by }) => by > 0)
    .sort((a, b) => b.by - a.by);
  return { claims: p, broken, contradiction: broken[0]?.by ?? 0 };
}
