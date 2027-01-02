/** Many items, or many options: what one question can't hold. */
import type { DecisionProvider, DecisionQuestions, DecisionResponse, DecisionText } from "../../src/decisions.js";
import { certaintyOf, probabilitiesOf } from "./agree.js";
import { each } from "./probe.js";
import { metered } from "./providers.js";

/**
 * Puts items in order by comparing two at a time: neighbours play each other, as in a chess tournament. `more` ends the
 * sentence "The text A …", such as "is more urgent than the text B".
 */
export async function rank<T>(
  provider: DecisionProvider,
  items: readonly T[],
  {
    more,
    text = String,
    rounds = Math.ceil(Math.log2(Math.max(2, items.length))) + 2,
    atOnce = 8,
  }: {
    more: string;
    text?: (item: T) => string;
    rounds?: number;
    atOnce?: number;
  },
): Promise<{ item: T; rating: number }[]> {
  const games: { a: number; b: number; won: number }[] = [];
  const played = new Set<string>();
  let rating = items.map(() => 0);
  const rate = () => {
    // Bradley and Terry: a wins against b by the chance of the difference; a weak pull to 0 keeps it finite
    const next = items.map(() => 0);
    for (let turn = 0; turn < 500; turn++) {
      const push = next.map((one) => -0.1 * one);
      for (const { a, b, won } of games) {
        const off = won - 1 / (1 + Math.exp(next[b]! - next[a]!));
        push[a]! += off;
        push[b]! -= off;
      }
      for (const at of next.keys()) next[at]! += 0.2 * push[at]!;
    }
    return next;
  };
  for (let round = 0; round < rounds; round++) {
    const order = [...items.keys()].sort((a, b) => rating[b]! - rating[a]!);
    const pairs: [number, number][] = [];
    while (order.length > 1) {
      const a = order.shift()!;
      const at = order.findIndex((b) => !played.has(`${Math.min(a, b)} ${Math.max(a, b)}`));
      if (at < 0) continue;
      const [b] = order.splice(at, 1);
      played.add(`${Math.min(a, b!)} ${Math.max(a, b!)}`);
      // Who comes first changes from round to round: models like the first one, or the last
      pairs.push(round % 2 ? [b!, a] : [a, b!]);
    }
    const won = await each(pairs, atOnce, async ([a, b]) => {
      const state = `Text A:\n${text(items[a]!)}\n\nText B:\n${text(items[b]!)}`;
      const instructions = `The text A ${more}.`;
      const criteria = { A: `yes: A ${more}`, B: "no, it is the other way round" };
      const { answers } = await provider.decide({
        state,
        questions: { first: { type: "choice", instructions, criteria } },
      });
      return probabilitiesOf(answers.first)?.A ?? 0.5;
    });
    for (const [at, [a, b]] of pairs.entries()) games.push({ a, b, won: won[at]! });
    rating = rate();
  }
  return items.map((item, at) => ({ item, rating: rating[at]! })).sort((a, b) => b.rating - a.rating);
}

/** Options with what they mean, or with options of their own. */
export type Tree = { readonly [option: string]: string | Tree };

/** Goes down a tree of options, the `beam` best ways at a time. For hundreds of them, which no single question takes. */
export async function descend(
  provider: DecisionProvider,
  { state, tree, instructions }: { state: DecisionText; tree: Tree; instructions: string },
  { beam = 2 }: { beam?: number } = {},
): Promise<{ path: string[]; p: number }[]> {
  let open: { path: string[]; p: number; below: Tree }[] = [{ path: [], p: 1, below: tree }];
  const done: { path: string[]; p: number }[] = [];
  const meaning = (one: string | Tree) => (typeof one === "string" ? one : Object.keys(one).join(", "));
  while (open.length) {
    const questions: DecisionQuestions = Object.fromEntries(
      open.map(({ below }, at) => [
        `way_${at}`,
        {
          type: "choice",
          instructions,
          criteria: Object.fromEntries(Object.entries(below).map(([k, v]) => [k, meaning(v)])),
        },
      ]),
    );
    const { answers } = await provider.decide({ state, questions });
    const next = open.flatMap(({ path, p, below }, at) => {
      const given = probabilitiesOf(answers[`way_${at}`]!) ?? {};
      return Object.entries(below).map(([name, one]) => ({ path: [...path, name], p: p * (given[name] ?? 0), one }));
    });
    const best = next.sort((a, b) => b.p - a.p).slice(0, beam);
    done.push(...best.flatMap(({ path, p, one }) => (typeof one === "string" ? [{ path, p }] : [])));
    open = best.flatMap(({ path, p, one }) => (typeof one === "string" ? [] : [{ path, p, below: one }]));
  }
  return done.sort((a, b) => b.p - a.p);
}

export interface Example<Q extends DecisionQuestions = DecisionQuestions> {
  state: DecisionText;
  /** What is right: true or false, an option, a level, a value. */
  truth: { readonly [Name in keyof Q]?: unknown };
}
export interface Row {
  name: string;
  /** Share of right answers; a level counts when it is the nearest one. */
  right: number;
  /** Per example. */
  cost: number;
  ms: number;
  failed: number;
}

export function isRight(answer: DecisionResponse["answers"][string], truth: unknown): boolean {
  if (answer.type === "noul") return answer.noul > 0.5 === truth;
  if (answer.type === "choice") return answer.choice === truth;
  if (answer.type === "score") return Math.round(answer.score) === truth;
  return "value" in answer && JSON.stringify(answer.value) === JSON.stringify(truth);
}

/** Tries them on examples. With `least`, `take` is the cheapest that is right often enough: the method for a use, measured. */
export async function compare<const Q extends DecisionQuestions>(
  providers: { readonly [name: string]: DecisionProvider },
  { questions, examples }: { questions: Q; examples: readonly Example<Q>[] },
  { least = 0.9, atOnce = 8 }: { least?: number; atOnce?: number } = {},
): Promise<{ rows: Row[]; take?: Row }> {
  const rows: Row[] = [];
  for (const [name, provider] of Object.entries(providers)) {
    const counted = metered(provider);
    let [right, asked, failed] = [0, 0, 0];
    await each(examples, atOnce, async ({ state, truth }) => {
      try {
        const { answers } = await counted.decide({ state, questions });
        for (const [question, one] of Object.entries(truth)) {
          asked++;
          if (isRight((answers as DecisionResponse["answers"])[question]!, one)) right++;
        }
      } catch {
        failed++;
      }
    });
    const { cost, ms, calls } = counted.spent;
    rows.push({ name, right: right / Math.max(1, asked), cost: cost / calls, ms: ms / calls, failed });
  }
  const take = rows.filter((row) => row.right >= least).sort((a, b) => a.cost - b.cost || a.ms - b.ms)[0];
  return { rows, ...(take && { take }) };
}

export { certaintyOf };
