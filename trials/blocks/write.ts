/** Can a model that only picks write? `bun trials/blocks/write.ts t9|write|spell|ahead` (OPENROUTER_API_KEY). Data in out/. */
import { readFileSync } from "node:fs";
import { createOpenRouterDecisionProvider, type DecisionProvider } from "../../src/decisions.js";
import { each, metered, probabilitiesOf, withModel } from "./index.js";

const openRouter = createOpenRouterDecisionProvider({ apiKey: process.env.OPENROUTER_API_KEY! });
const MODELS = {
  jev: "typesafe/jev-1.16",
  google: "google/gemini-decision-2",
  openai: "openai/gpt-6-luna-decisions",
  liquid: "liquid/d1.3",
};
const model = (name: string) => metered(withModel(openRouter, MODELS[name as keyof typeof MODELS]));

/** The best of them, with how sure it is. */
async function pick(provider: DecisionProvider, state: unknown, instructions: string, options: readonly string[]) {
  const criteria = Object.fromEntries(options.map((one) => [one, null]));
  const { answers } = await provider.decide({
    state: state as string,
    questions: { next: { type: "choice", instructions, criteria } },
  });
  const given = Object.entries(probabilitiesOf(answers.next) ?? {}).sort(([, a], [, b]) => b! - a!)[0];
  return { word: given?.[0] ?? options[0]!, p: given?.[1] ?? 0 };
}

const clean = (text: string) =>
  text
    .replaceAll("\\n", " ")
    .replaceAll('\\"', '"')
    .toLowerCase()
    .replace(/[^a-z'.,!? ]/g, " ");
const tokens = (text: string) => clean(text).match(/[a-z']+|[.,!?]/g) ?? [];
const train = JSON.parse(readFileSync("out/yelp-train.json", "utf8")) as string[];

const KEYS = ["abc", "def", "ghi", "jkl", "mno", "pqrs", "tuv", "wxyz"];
const digits = (word: string) => [...word].map((one) => 2 + KEYS.findIndex((key) => key.includes(one))).join("");

async function t9() {
  const count = new Map<string, number>();
  for (const word of readFileSync("out/words.txt", "utf8")
    .split("\n")
    .filter((one) => /^[a-z]{2,}$|^[ai]$/.test(one)))
    count.set(word, 1);
  for (const word of train.flatMap(tokens)) if (count.has(word)) count.set(word, count.get(word)! + 1);
  const byDigits = Map.groupBy(count.keys(), digits);
  const test = (JSON.parse(readFileSync("out/yelp-0.json", "utf8")) as { rows: { row: { text: string } }[] }).rows;
  const sentences = test
    .flatMap(({ row }) => row.text.replaceAll("\\n", " ").match(/[A-Z][^.!?"]{40,110}[.!?]/g) ?? [])
    .slice(0, 60);
  const cases = sentences.flatMap((sentence) => {
    const all = clean(sentence).match(/[a-z']+/g)!;
    return all.flatMap((word, at) => {
      const options = byDigits.get(digits(word.replaceAll("'", ""))) ?? [];
      return options.length > 1 && options.includes(word)
        ? [
            {
              before: all.slice(0, at).join(" "),
              after: all
                .slice(at + 1)
                .map((one) => digits(one.replaceAll("'", "")))
                .join(" "),
              word,
              options,
            },
          ]
        : [];
    });
  });
  console.log(
    `${cases.length} words with the same keys as others, e.g. ${cases
      .slice(0, 4)
      .map(({ options }) => options.slice(0, 5).join("/"))
      .join(", ")}`,
  );
  const often = cases.filter(({ word, options }) => options.every((one) => count.get(one)! <= count.get(word)!)).length;
  console.log(`the most frequent word: ${((100 * often) / cases.length).toFixed(0)} % right`);
  for (const name of Object.keys(MODELS)) {
    const counted = model(name);
    const right = await each(cases, 10, async ({ before, word, options }) => {
      const choices = [...options].sort((a, b) => count.get(b)! - count.get(a)!).slice(0, 12);
      const state = `A restaurant review, typed so far: "${before} ___"`;
      return (
        (await pick(counted, state, "Which word belongs in the gap?", choices).catch(() => ({ word: "" }))).word ===
        word
      );
    });
    console.log(
      `${name}: ${((100 * right.filter(Boolean).length) / cases.length).toFixed(0)} % right, $${counted.spent.cost.toFixed(5)}, ${(counted.spent.ms / counted.spent.calls).toFixed(0)} ms a word`,
    );
  }
}

/** What follows these two words in the reviews, else this one. */
function follower() {
  const after = new Map<string, Map<string, number>>();
  const note = (key: string, word: string) => {
    const all = after.get(key) ?? after.set(key, new Map()).get(key)!;
    all.set(word, (all.get(word) ?? 0) + 1);
  };
  for (const text of train) {
    const all = [".", ...tokens(text)];
    for (let at = 1; at < all.length; at++) {
      note(all[at - 1]!, all[at]!);
      if (at > 1) note(`${all[at - 2]} ${all[at - 1]}`, all[at]!);
    }
  }
  return (words: readonly string[], most: number) => {
    const found = [words.slice(-2).join(" "), words.at(-1)!].flatMap((key) =>
      [...(after.get(key) ?? [])].sort(([, a], [, b]) => b - a).map(([word]) => word),
    );
    return [...new Set(found)].slice(0, most);
  };
}
const joined = (words: readonly string[]) =>
  words
    .slice(1)
    .join(" ")
    .replace(/ ([.,!?])/g, "$1");

async function write() {
  const next = follower();
  const plain = ["."];
  while (plain.length < 28) plain.push(next(plain, 1)[0]!);
  console.log(`always the most frequent word: ${joined(plain)}\n`);
  const goals = [
    "The pizza was cold and the waiter was rude. We will not come back.",
    "A happy review of a small mexican place with great tacos and friendly staff.",
  ];
  await Promise.all(
    goals.flatMap((goal) =>
      ["jev", "google", "openai"].map(async (name) => {
        const counted = model(name);
        const words = ["."];
        while (words.length < 34) {
          const options = next(words, 14);
          const state = { "what the review should say": goal, "written so far": joined(words) || "(nothing yet)" };
          const { word } = await pick(
            counted,
            state,
            "Which word should come next, so that the review says this in good English and doesn't repeat itself?",
            options,
          );
          words.push(word);
          if (/[.!?]/.test(word) && words.length > 24) break;
        }
        console.log(
          `${name}, "${goal.slice(0, 40)}…": ${joined(words)}\n   ${counted.spent.calls} calls, ${(counted.spent.ms / 1000).toFixed(1)} s, $${counted.spent.cost.toFixed(5)}`,
        );
      }),
    ),
  );
}

async function spell() {
  const questions: [string, string][] = [
    ["What is the capital of France?", "paris"],
    ["Which animal says meow?", "cat"],
    ["What is the chemical element with the symbol Fe?", "iron"],
    ["Who wrote Romeo and Juliet? (last name)", "shakespeare"],
    ["What is the largest planet of the solar system?", "jupiter"],
    ["What is the German word for butterfly?", "schmetterling"],
    ["What is 7 times 8, as a word without spaces or hyphens?", "fiftysix"],
    ["What is the opposite of cheap?", "expensive"],
    ["In which country is Mount Fuji?", "japan"],
    ["Which instrument has 88 keys?", "piano"],
  ];
  const letters = [..."abcdefghijklmnopqrstuvwxyz", "(the word is complete)"];
  for (const name of Object.keys(MODELS)) {
    const counted = model(name);
    const got = await each(questions, 5, async ([question]) => {
      let word = "";
      while (word.length < 16) {
        const state = { question, "answer, spelled so far": word || "(nothing yet)" };
        const { word: letter } = await pick(counted, state, "Which letter comes next in the answer?", letters);
        if (letter.length > 1) break;
        word += letter;
      }
      return word;
    });
    const right = got.filter((word, at) => word === questions[at]![1]).length;
    console.log(
      `${name}: ${right} of ${questions.length}: ${got.join(", ")} | ${counted.spent.calls} calls, $${counted.spent.cost.toFixed(5)}`,
    );
  }
}

/** As in a text field: two letters of a word are there, or none. Which word is it? */
async function ahead() {
  const count = new Map<string, number>();
  for (const word of train.flatMap(tokens)) count.set(word, (count.get(word) ?? 0) + 1);
  const next = follower();
  const test = (JSON.parse(readFileSync("out/yelp-100.json", "utf8")) as { rows: { row: { text: string } }[] }).rows;
  const cases = test
    .flatMap(({ row }, at) => {
      const all = [".", ...tokens(row.text)].slice(0, 120);
      return [20, 35, 50].flatMap((from) => {
        const place = all.findIndex((word, here) => here > from + (at % 7) && word.length > 4);
        return place > 0 ? [{ before: all.slice(0, place), word: all[place]! }] : [];
      });
    })
    .slice(0, 220);
  const often = [...count]
    .filter(([word]) => word.length > 2)
    .sort(([, a], [, b]) => b - a)
    .map(([word]) => word);
  const ways = {
    "two letters typed": ({ before, word }: (typeof cases)[0]) => {
      const fit = next(before, 400).filter((one) => one.startsWith(word.slice(0, 2)) && one.length > 2);
      return [...new Set([...fit, ...often.filter((one) => one.startsWith(word.slice(0, 2)))])].slice(0, 20);
    },
    "nothing typed": ({ before }: (typeof cases)[0]) => next(before, 20),
  };
  for (const [way, offer] of Object.entries(ways)) {
    const offered = cases.map(offer);
    const share = (some: readonly boolean[]) => `${((100 * some.filter(Boolean).length) / cases.length).toFixed(0)} %`;
    console.log(
      `${way}: right one offered ${share(offered.map((some, at) => some.includes(cases[at]!.word)))}, first of the statistics ${share(offered.map((some, at) => some[0] === cases[at]!.word))}`,
    );
    for (const name of ["jev", "google", "liquid"]) {
      const counted = model(name);
      const got = await each(cases, 12, async ({ before, word }, at) => {
        if (offered[at]!.length < 2) return { right: offered[at]![0] === word, p: 1 };
        const state = `${joined(before).slice(-400)} ___`;
        const said = await pick(counted, state, "Which word did the writer put in the gap?", offered[at]!).catch(
          () => ({ word: "", p: 0 }),
        );
        return { right: said.word === word, p: said.p };
      });
      const sure = got.filter(({ p }) => p > 0.6);
      console.log(
        `  ${name}: ${share(got.map(({ right }) => right))}; shown only when surer than 0.6: ${sure.length} of ${cases.length}, ${((100 * sure.filter(({ right }) => right).length) / sure.length).toFixed(0)} % right | ${(counted.spent.ms / counted.spent.calls).toFixed(0)} ms, $${(counted.spent.cost / counted.spent.calls).toFixed(6)} each`,
      );
    }
  }
}

await { t9, write, spell, ahead }[process.argv[2] as "t9"]();
