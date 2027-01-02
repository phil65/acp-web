import { expect, test } from "bun:test";
import type { DecisionAnswer, DecisionProvider, DecisionQuestion, DecisionRequest } from "../../src/decisions.js";
import {
  agreementOf,
  because,
  calibrated,
  cascade,
  check,
  compare,
  curveOf,
  descend,
  distance,
  panel,
  rank,
  reversed,
  steady,
} from "./index.js";

type Say = (question: DecisionQuestion, state: string, name: string) => DecisionAnswer;
/** A model that is a function. */
function fake(say: Say): DecisionProvider & { asked: DecisionRequest[] } {
  const asked: DecisionRequest[] = [];
  const decide = async (request: DecisionRequest) => {
    asked.push(request);
    const all = Object.entries(request.questions).map(([name, one]) => [name, say(one, String(request.state), name)]);
    return { model: "fake", answers: Object.fromEntries(all), usage: { input_tokens: 1, output_tokens: 0, cost: 0.1 } };
  };
  return { decide: decide as unknown as DecisionProvider["decide"], asked };
}
const noul = (p: number): DecisionAnswer => ({ type: "noul", noul: p });
const choice = (probabilities: Record<string, number>): DecisionAnswer => ({
  type: "choice",
  choice: Object.entries(probabilities).sort(([, a], [, b]) => b - a)[0]![0],
  probabilities,
});
const level = (at: number, of: number): DecisionAnswer => ({
  type: "score",
  score: at,
  probabilities: Object.fromEntries(Array.from({ length: of }, (_, one) => [one, Number(one === at)])),
});

test("how far apart answers are", () => {
  const scale = { type: "score" as const, criteria: ["a", "b", "c", "d", "e"] };
  expect(distance(scale, level(0, 5), level(1, 5))).toBeCloseTo(0.25);
  expect(distance(scale, level(0, 5), level(4, 5))).toBeCloseTo(1);
  const pick = { type: "choice" as const, criteria: { x: null, y: null } };
  expect(distance(pick, choice({ x: 0.9, y: 0.1 }), choice({ x: 0.1, y: 0.9 }))).toBeCloseTo(0.8);
  expect(distance(pick, choice({ x: 1 }), { type: "refusal" })).toBeUndefined();
  const number = { type: "extract_number" as const };
  const value = (one: number | null): DecisionAnswer => ({ type: "extract_number", value: one });
  expect(agreementOf(number, [value(100), value(100), value(50)])).toBeCloseTo(2 / 3);
  expect(distance(number, value(null), value(3))).toBe(1);
});

test("a panel pools, says how much they agree, and does without one that fails", async () => {
  const broken = fake(() => {
    throw new Error("429");
  });
  const members = { a: fake(() => noul(0.9)), b: fake(() => noul(0.3)), broken };
  const said = await panel(members).decide({ state: "x", questions: { q: { type: "noul", instructions: "?" } } });
  expect(said.answers.q).toEqual({ type: "noul", noul: 0.6 });
  expect(said.agreement?.q).toBeCloseTo(0.4);
  expect(said.failed).toEqual({ broken: "429" });
  expect(said.usage?.cost).toBeCloseTo(0.2);
});

test("reversed asks the other way round and answers as asked", async () => {
  // It always takes the last option or level: steady finds that out
  const lazy = fake((question) => {
    if (question.type === "score") return level(question.criteria.length - 1, question.criteria.length);
    if (question.type !== "choice") return noul(1);
    return choice({ [Object.keys(question.criteria).at(-1)!]: 1 });
  });
  const questions = {
    which: { type: "choice", criteria: { x: null, y: null } },
    much: { type: "score", criteria: ["low", "mid", "high"] },
    so: { type: "noul", instructions: "So it is." },
  } as const;
  const back = await reversed(lazy).decide({ state: "", questions });
  expect(back.answers).toMatchObject({ which: { choice: "x" }, much: { score: 0 }, so: { noul: 1 } });
  expect((await steady(lazy).decide({ state: "", questions })).agreement).toEqual({ which: 0, much: 0, so: 1 });
});

test("a cascade only asks on where the first wasn't sure", async () => {
  const cheap = fake((_question, _state, name) => noul(name === "clear" ? 0.97 : 0.6));
  const better = fake(() => noul(0.1));
  const questions = { clear: { type: "noul", instructions: "a" }, open: { type: "noul", instructions: "b" } } as const;
  const said = await cascade([cheap, better]).decide({ state: "", questions });
  expect(said).toMatchObject({ answers: { clear: { noul: 0.97 }, open: { noul: 0.1 } }, step: { clear: 0, open: 1 } });
  expect(Object.keys(better.asked[0]!.questions)).toEqual(["open"]);
});

test("a curve puts a model right that is too sure", async () => {
  const examples = Array.from({ length: 100 }, (_, at) => ({
    p: at % 2 ? 0.99 : 0.01,
    truth: (at % 2 === 1) !== at % 5 < 1,
  }));
  const curve = curveOf(examples);
  const said = await calibrated(
    fake(() => noul(0.99)),
    { q: curve },
  ).decide({
    state: "",
    questions: { q: { type: "noul" } },
  });
  expect(said.answers.q).toMatchObject({ noul: expect.closeTo(0.8, 1) });
});

test("because finds the sentence an answer stands on", async () => {
  const model = fake((_question, state) => noul(state.includes("refund") ? 0.9 : 0.1));
  const { parts } = await because(model, {
    state: "Hello there. I want a refund. Thanks!",
    questions: { q: { type: "noul", instructions: "Asks for money back." } },
  });
  expect(parts.q![0]).toEqual({ text: "I want a refund.", weight: expect.closeTo(0.8) });
});

test("check names the rule that is broken", async () => {
  const model = fake((question) => noul(String(question.instructions).startsWith("A") ? 0.9 : 0.2));
  const said = await check(model, {
    state: "",
    claims: { refund: "A refund is asked for", money: "Money is asked for" },
    rules: [
      ["refund", "implies", "money"],
      ["refund", "excludes", "money"],
    ],
  });
  expect(said.broken).toEqual([
    { rule: ["refund", "implies", "money"], by: expect.closeTo(0.7) },
    { rule: ["refund", "excludes", "money"], by: expect.closeTo(0.1) },
  ]);
});

test("rank puts in order, descend goes down", async () => {
  const bigger = fake((_question, state) => {
    const [a, b] = state.match(/\d+/g)!.map(Number);
    return choice({ A: a! > b! ? 0.9 : 0.1, B: a! > b! ? 0.1 : 0.9 });
  });
  const items = [3, 9, 1, 7, 5, 8, 2, 6, 4];
  const order = (await rank(bigger, items, { more: "is bigger" })).map(({ item }) => item);
  expect(order.slice(0, 2)).toEqual([9, 8]);
  expect(order.at(-1)).toBe(1);

  const animal = fake((question) => {
    const names = Object.keys((question as { criteria: object }).criteria);
    return choice(names.includes("animal") ? { animal: 0.6, thing: 0.4 } : { [names[0]!]: 0.9, [names[1]!]: 0.1 });
  });
  const ways = await descend(animal, {
    state: "",
    instructions: "What is it?",
    tree: { animal: { cat: "says meow", dog: "barks" }, thing: { lamp: "gives light", door: "opens" } },
  });
  expect(ways.map(({ path }) => path.join("/"))).toEqual(["animal/cat", "thing/lamp"]);
});

test("compare takes the cheapest that is good enough", async () => {
  const good = fake((_question, state) => noul(state === "yes" ? 0.9 : 0.1));
  const bad = fake(() => noul(0.9));
  const { rows, take } = await compare(
    { bad, good, twice: steady(good) },
    {
      questions: { q: { type: "noul", instructions: "yes" } },
      examples: ["yes", "no"].map((state) => ({ state, truth: { q: state === "yes" } })),
    },
  );
  expect(rows.map(({ right }) => right)).toEqual([0.5, 1, 1]);
  expect(take?.name).toBe("good");
});
