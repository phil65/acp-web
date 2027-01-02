import { expect, test } from "bun:test";
import type { DecisionProvider, DecisionRequest } from "../../src/decisions.js";
import { name, offers } from "./name.js";

const words = ["chair", "chain", "chandelier", "cup", "cat", "car", "carpet", "table", "the", "tea", "zebra"].map(
  (word, at) => ({
    word,
    weight: 20 - at,
  }),
);

test("strong beginnings get a place of their own, and every word can be reached", () => {
  const given = offers(words, "", 7);
  expect(given.map(({ label }) => label)).toEqual(["ca…", "chai…", "cha…", "ch…", "c…", "t…", "zebra"]);
  expect(new Set(given.flatMap((one) => one.words)).size).toBe(words.length);
});

test("finds each word when the model knows what it wants", async () => {
  for (const { word } of words) {
    const decide = async ({ questions }: DecisionRequest) => {
      const answers = Object.entries(questions).map(([key, one]) => {
        const labels = Object.keys((one as { criteria: object }).criteria);
        expect(labels.length).toBeGreaterThan(1);
        const fit = labels.filter(
          (label) => label === word || (label.endsWith("…") && word.startsWith(label.slice(0, -1))),
        );
        const probabilities = Object.fromEntries(
          labels.map((label) => [label, fit.includes(label) ? 1 / fit.length : 0]),
        );
        return [key, { type: "choice", choice: fit[0] ?? labels[0], probabilities }];
      });
      return { model: "fake", answers: Object.fromEntries(answers) };
    };
    const provider = { decide } as unknown as DecisionProvider;
    expect((await name(provider, { state: "", instructions: "Which word?" }, words, { most: 7 }))[0]?.word).toBe(word);
  }
});
