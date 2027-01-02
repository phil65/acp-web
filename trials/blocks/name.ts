/**
 * Any word of a dictionary from a model that only picks, here: what is in a photo? `bun trials/blocks/name.ts <model>`
 * (OPENROUTER_API_KEY). Data in out/.
 */
import { readFileSync } from "node:fs";
import {
  createOpenRouterDecisionProvider,
  type DecisionProvider,
  type DecisionQuestions,
  type DecisionText,
} from "../../src/decisions.js";
import { each, metered, probabilitiesOf, withModel } from "./index.js";

type Word = { word: string; weight: number };
/** What is offered at one place: a piece of a word with all that begin so, or a whole word. */
export interface Offer {
  label: string;
  hint?: string;
  prefix: string;
  words: readonly Word[];
}

/**
 * The beginnings to offer after `prefix`, as on an old phone that guesses. First each next letter; then, as long as there is room, the
 * strongest piece of whatever has the most behind it gets a place of its own: "c…" and next to it "ch…", or a whole word. "c…" still has
 * them all, so nothing is lost when a model takes the shorter one.
 */
export function offers(words: readonly Word[], prefix: string, most: number): Offer[] {
  const weigh = (some: readonly Word[]) => some.reduce((sum, { weight }) => sum + weight, 0);
  const split = (from: readonly Word[], at: string) =>
    [...Map.groupBy(from, ({ word }) => word.slice(0, at.length + 1))].map(([start, some]) => ({
      prefix: start,
      words: some,
      weight: weigh(some),
    }));
  const groups = split(words, prefix).map((one) => ({ ...one, left: one.weight, parts: split(one.words, one.prefix) }));
  while (groups.length < most) {
    const from = groups.filter((one) => one.words.length > 1 && one.parts.length).sort((a, b) => b.left - a.left)[0];
    if (!from) break;
    const part = from.parts.sort((a, b) => b.weight - a.weight).shift()!;
    from.left -= part.weight;
    // The word that is the beginning itself has no further letter
    const ends = part.prefix === from.prefix;
    if (!ends || part.words.length === 1)
      groups.push({ ...part, left: part.weight, parts: ends ? [] : split(part.words, part.prefix) });
  }
  const seen = new Set<string>();
  return groups
    .map(({ prefix: start, words: some }) => {
      if (some.length === 1) return { label: some[0]!.word, prefix: some[0]!.word, words: some };
      const known = [...some].sort((a, b) => b.weight - a.weight).slice(0, 6);
      return {
        label: `${start}…`,
        hint: `a word that begins with "${start}", such as ${known.map(({ word }) => word).join(", ")}`,
        prefix: start,
        words: some,
      };
    })
    .filter(({ label }) => !seen.has(label) && seen.add(label))
    .sort((a, b) => (a.label < b.label ? -1 : 1));
}

interface Asked {
  state: DecisionText;
  instructions: string;
}

/** Piece by piece, the `beam` best ways at a time, all of them in one request. */
export async function name(
  provider: DecisionProvider,
  { state, instructions }: Asked,
  words: readonly Word[],
  { most = 40, beam = 3 }: { most?: number; beam?: number } = {},
): Promise<{ word: string; p: number; way: string[] }[]> {
  let open = [{ prefix: "", words, p: 1, way: [] as string[] }];
  const done: { word: string; p: number; way: string[] }[] = [];
  while (open.length) {
    const all = open.map((one) => offers(one.words, one.prefix, most));
    const questions: DecisionQuestions = Object.fromEntries(
      all.flatMap((some, at) =>
        some.length < 2
          ? []
          : [
              [
                `way_${at}`,
                {
                  type: "choice",
                  instructions: open[at]!.prefix
                    ? `${instructions} The word begins with "${open[at]!.prefix}".`
                    : instructions,
                  criteria: Object.fromEntries(some.map(({ label, hint }) => [label, hint ?? null])),
                },
              ],
            ],
      ),
    );
    // Where there is only one way on, nobody has to be asked
    const answers = Object.keys(questions).length ? (await provider.decide({ state, questions })).answers : {};
    const found = all.flatMap((some, at) => {
      const answer = answers[`way_${at}`];
      const given = answer ? (probabilitiesOf(answer) ?? {}) : { [some[0]!.label]: 1 };
      return some.map((one) => ({
        ...one,
        p: open[at]!.p * (given[one.label] ?? 0),
        way: [...open[at]!.way, one.label],
      }));
    });
    // The same beginning by two ways counts once, with both
    const next = [...Map.groupBy(found, (one) => `${one.prefix} ${one.words.length}`).values()].map((same) => ({
      ...same[0]!,
      p: same.reduce((sum, { p }) => sum + p, 0),
    }));
    const best = [...next, ...done.map((one) => ({ ...one, prefix: one.word, words: [] as Word[] }))]
      .sort((a, b) => b.p - a.p)
      .slice(0, beam);
    done.length = 0;
    for (const one of best) if (one.words.length <= 1) done.push({ word: one.prefix, p: one.p, way: one.way });
    open = best.filter((one) => one.words.length > 1);
  }
  const last = [...Map.groupBy(done, ({ word }) => word).values()].map(([first]) => first!);
  if (last.length < 2) return last;
  // Letters have brought them here; now each is judged as a word
  const criteria = Object.fromEntries(last.map(({ word }) => [word, null]));
  const { answers } = await provider.decide({ state, questions: { last: { type: "choice", instructions, criteria } } });
  const given = probabilitiesOf(answers.last!) ?? {};
  return last.map((one) => ({ ...one, p: given[one.word] ?? 0 })).sort((a, b) => b.p - a.p);
}

/** Without letters: the dictionary in groups, the best of each against each other. */
export async function heats(
  provider: DecisionProvider,
  { state, instructions }: Asked,
  words: readonly Word[],
  group = 200,
): Promise<string> {
  let left = words.map(({ word }) => word);
  while (left.length > 1) {
    const groups = Array.from({ length: Math.ceil(left.length / group) }, (_, at) =>
      left.filter((_one, place) => place % Math.ceil(left.length / group) === at),
    );
    const requests = Array.from({ length: Math.ceil(groups.length / 5) }, (_, at) => groups.slice(at * 5, at * 5 + 5));
    const won = await each(requests, 10, async (some) => {
      const questions: DecisionQuestions = Object.fromEntries(
        some.map((one, at) => [
          `group_${at}`,
          { type: "choice", instructions, criteria: Object.fromEntries(one.map((word) => [word, null])) },
        ]),
      );
      const { answers } = await provider.decide({ state, questions });
      // Two of each: the right one may be in a group with its double
      const keep = groups.length > 1 ? 2 : 1;
      return some.flatMap((_, at) =>
        Object.entries(probabilitiesOf(answers[`group_${at}`]!) ?? {})
          .sort(([, a], [, b]) => b! - a!)
          .slice(0, keep)
          .map(([word]) => word),
      );
    });
    left = won.flat();
  }
  return left[0]!;
}

async function letters(provider: DecisionProvider, { state, instructions }: Asked): Promise<string> {
  let word = "";
  while (word.length < 14) {
    const criteria = Object.fromEntries([..."abcdefghijklmnopqrstuvwxyz", "(complete)"].map((one) => [one, null]));
    const asked = `${instructions} Spell it: which letter comes after "${word}"?`;
    const { answers } = await provider.decide({
      state,
      questions: { next: { type: "choice", instructions: asked, criteria } },
    });
    const [letter] = Object.entries(probabilitiesOf(answers.next!) ?? {}).sort(([, a], [, b]) => b! - a!)[0]!;
    if (letter.length > 1) break;
    word += letter;
  }
  return word;
}

if (import.meta.main) {
  const photos = JSON.parse(readFileSync("out/photos.json", "utf8")) as {
    word: string;
    data: string;
    format: "jpeg" | "png";
  }[];
  const lines = readFileSync("out/en50k.txt", "utf8")
    .split("\n")
    .map((line) => line.split(" "));
  const needed = new Set(photos.map(({ word }) => word));
  // Subtitles have names and noise: only what a dictionary of English has, too
  const real = new Set(readFileSync("out/dict.txt", "utf8").split("\n"));
  // The root of how often it is said: a chandelier is rare in films, but not on pictures
  const words = lines
    .filter(([word], at) => /^[a-z]{3,}$/.test(word!) && real.has(word!) && (at < 24_000 || needed.has(word!)))
    .map(([word, count]) => ({ word: word!, weight: Math.sqrt(Number(count)) }));
  const direct = withModel(
    createOpenRouterDecisionProvider({ apiKey: process.env.OPENROUTER_API_KEY! }),
    process.argv[2]!,
  );
  const provider: DecisionProvider = {
    async decide(request, options) {
      for (let wait = 1000; ; wait *= 2) {
        try {
          return await direct.decide(request, options);
        } catch (error) {
          if (wait > 8000 || !String(error).includes("429")) throw error;
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      }
    },
  };
  console.log(`${process.argv[2]}: ${words.length} words, ${photos.length} photos`);
  const ways: { [way: string]: (provider: DecisionProvider, asked: Asked) => Promise<string> } = {
    letters: (one, asked) => letters(one, asked),
    "pieces, 1 way": async (one, asked) => (await name(one, asked, words, { beam: 1 }))[0]?.word ?? "",
    "pieces, 3 ways": async (one, asked) => (await name(one, asked, words))[0]?.word ?? "",
    heats: (one, asked) => heats(one, asked, words),
  };
  const all = process.argv[3] ? process.argv[3].split("|") : Object.keys(ways);
  await Promise.all(
    all.map(async (way) => {
      const counted = metered(provider);
      const start = performance.now();
      const got = await each(photos, way === "heats" ? 2 : 8, async ({ data, format }) => {
        const url = `data:image/${format};base64,${data}`;
        const state = [
          { type: "text", text: "The photo:" },
          { type: "image_url", image_url: { url } },
        ];
        const asked = { state, instructions: "Which word names the main thing in the photo?" };
        return ways[way]!(counted, asked).catch(
          (error: Error) => `(${error.message.slice(0, Number(process.env.LONG ?? 60))})`,
        );
      });
      const right = got.filter((word, at) => word === photos[at]!.word).length;
      const wrong = got.flatMap((word, at) => (word === photos[at]!.word ? [] : [`${photos[at]!.word}: ${word}`]));
      const { calls, cost, ms } = counted.spent;
      console.log(
        `${way.padEnd(15)}${right} of ${photos.length}, ${(calls / photos.length).toFixed(1)} calls a photo at ${(ms / calls).toFixed(0)} ms, $${(cost / photos.length).toFixed(5)} a photo, ${((performance.now() - start) / 1000).toFixed(0)} s in all | ${wrong.join(", ")}`,
      );
    }),
  );
}
