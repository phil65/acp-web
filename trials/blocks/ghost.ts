/**
 * Ghost text from real prompts: `bun trials/blocks/ghost.ts past|words|writes|both|free` (OPENROUTER_API_KEY). Reads
 * out/history/prompts.json, `{ before, prompt }[]` by time: the assistant's reply, and what the user sent then.
 */
import { readFileSync } from "node:fs";
import { createOpenRouterDecisionProvider } from "../../src/decisions.js";
import { type GhostMessage, cleanSuggestion, requestByokSuggestion } from "../../src/ui/ghost.js";
import { each, metered, probabilitiesOf, withModel } from "./index.js";

const apiKey = process.env.OPENROUTER_API_KEY!;
const openRouter = createOpenRouterDecisionProvider({ apiKey });
const MODELS = {
  jev: "typesafe/jev-1.16",
  google: "google/gemini-decision-2",
  liquid: "liquid/d1.3",
};
const rows = JSON.parse(readFileSync("out/history/prompts.json", "utf8")) as {
  before: string;
  prompt: string;
}[];
const CASES = Number(process.env.CASES ?? 240);
/** Spread over the last quarter; all before one is its past. */
const places = Array.from({ length: CASES }, (_, at) => Math.floor(rows.length * (0.75 + (0.25 * at) / CASES)));

const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}_'-]+/gu) ?? [];
const end = (text: string, most = 1200) => (text.length > most ? `…${text.slice(-most)}` : text);
const percent = (part: number, all: number) => (all ? `${((100 * part) / all).toFixed(0)} %` : "-");

type Guess = { text: string; p: number };
/** Shown from some certainty on: how often, how often right, and the right letters it gives per place. */
function report(name: string, guesses: readonly Guess[], rest: readonly string[], extra = "") {
  const line = [0, 0.5, 0.7, 0.9].map((limit) => {
    let shown = 0;
    let right = 0;
    let letters = 0;
    for (const [at, { text, p }] of guesses.entries()) {
      if (!text.trim() || p < limit) continue;
      shown++;
      const got = agreed(text, rest[at]!);
      if (got) right++;
      letters += got;
    }
    return `≥${limit}: shown ${percent(shown, guesses.length)}, right ${percent(right, shown)}, ${(letters / guesses.length).toFixed(2)} letters`;
  });
  console.log(`${name}\n   ${line.join("\n   ")}${extra && `\n   ${extra}`}`);
}
/** How many letters of whole words are as the user wrote them, from the start. */
function agreed(text: string, rest: string) {
  const [a, b] = [text.toLowerCase().trimStart(), rest.toLowerCase().trimStart()];
  let same = 0;
  for (const part of a.match(/\s*\S+/g) ?? []) {
    const next = same + part.length;
    const whole = b.slice(0, next) === a.slice(0, next) && !/[\p{L}\p{N}]/u.test(b[next] ?? " ");
    if (!whole) {
      const bare = part.replace(/[.,!?:;]+$/, "");
      const at = same + bare.length;
      return b.slice(0, at) === a.slice(0, at) && !/[\p{L}\p{N}]/u.test(b[at] ?? " ") ? at : same;
    }
    same = next;
  }
  return same;
}

async function choose(provider: ReturnType<typeof metered>, state: unknown, instructions: string, options: string[]) {
  if (options.length < 2) return { text: options[0] ?? "", p: 1 };
  const criteria = Object.fromEntries(options.map((one) => [one, null]));
  const question = { type: "choice", instructions, criteria } as const;
  const given = await provider.decide({ state: state as string, questions: { next: question } }).catch(() => null);
  // A refusal, or a failed request: nothing is shown
  const answer = given?.answers.next;
  const best = Object.entries((answer && probabilitiesOf(answer)) ?? {}).sort(([, a], [, b]) => b! - a!)[0];
  return { text: best?.[0] ?? "", p: best?.[1] ?? 0 };
}
const spentBy = ({ spent }: ReturnType<typeof metered>) =>
  `${(spent.ms / spent.calls).toFixed(0)} ms, $${(spent.cost / spent.calls).toFixed(6)} each`;

/** Which earlier prompt is it? By how often and how long ago, or by a model that knows the reply. */
async function past() {
  const NONE = "(something else)";
  await Promise.all(
    [0, 1, 3].map(async (typed) => {
      const offered = places.map((place) => {
        const seen = new Map<string, { text: string; count: number; last: number }>();
        for (const [at, { prompt }] of rows.slice(0, place).entries()) {
          const key = plain(prompt);
          seen.set(key, { text: prompt, count: (seen.get(key)?.count ?? 0) + 1, last: at });
        }
        const recent = [...seen.values()].sort((a, b) => b.last - a.last);
        const start = rows[place]!.prompt.slice(0, typed).toLowerCase();
        return recent
          .map((one, rank) => ({
            ...one,
            score: (1 + Math.log1p(one.count)) / (1 + (typed ? 0.15 : 0.02) * rank),
          }))
          .filter(({ text, count }) => text.toLowerCase().startsWith(start) && (typed || count > 1))
          .sort((a, b) => b.score - a.score)
          .slice(0, 15)
          .map(({ text }) => text);
      });
      const truth = places.map((place) => plain(rows[place]!.prompt));
      const is = (at: number, text: string) => plain(text) === truth[at];
      const among = offered.filter((some, at) => some.some((one) => is(at, one))).length;
      const first = offered.filter((some, at) => some[0] && is(at, some[0])).length;
      const long = offered.filter((some, at) => some.some((one) => is(at, one)) && truth[at]!.length > 12).length;
      const out = [
        `\n${typed} letters typed: among the 15 ${percent(among, CASES)} (longer than 12 letters: ${percent(long, CASES)}), first by frequency and age ${percent(first, CASES)}`,
      ];
      await Promise.all(
        Object.entries(MODELS).map(async ([name, model]) => {
          const provider = metered(withModel(openRouter, model));
          const got = await each(places, 10, async (place, at) => {
            const state = {
              "the assistant's last message": end(rows[place]!.before),
              "the user has typed": rows[place]!.prompt.slice(0, typed) || "(nothing yet)",
            };
            return choose(provider, state, "Which message does the user send now?", [
              ...offered[at]!.slice(0, 15),
              NONE,
            ]);
          });
          const shown = (limit: number) => {
            const some = got.flatMap(({ text, p }, at) => (text && text !== NONE && p >= limit ? [is(at, text)] : []));
            return `≥${limit}: shown ${percent(some.length, CASES)}, right ${percent(some.filter(Boolean).length, some.length)}`;
          };
          out.push(`  ${name}: ${[0, 0.5, 0.7].map(shown).join(" | ")} | ${spentBy(provider)}`);
        }),
      );
      console.log(out.join("\n"));
    }),
  );
}

interface Place {
  before: string;
  typed: string;
  rest: string;
  options: string[];
  /** How much of what was said after these words the first option is. */
  share: number;
}
/** Places in the prompts, `letters` into a word, with the words that statistics of the past and the reply offer. */
function cut(letters: number): Place[] {
  const after = new Map<string, Map<string, number>>();
  const note = (key: string, word: string) => {
    const all = after.get(key) ?? after.set(key, new Map()).get(key)!;
    all.set(word, (all.get(word) ?? 0) + 1);
  };
  /** A new user has few: only the last so many prompts are known. */
  const KNOWN = Number(process.env.KNOWN ?? Infinity);
  const often = (key: string) => [...(after.get(key) ?? [])].sort(([, a], [, b]) => b - a).map(([word]) => word);
  let learned = 0;
  return places.flatMap((place, at) => {
    if (KNOWN < Infinity) {
      after.clear();
      learned = place - KNOWN;
    }
    for (; learned < place; learned++) {
      const all = ["^", ...wordsOf(rows[learned]!.prompt)];
      for (let here = 1; here < all.length; here++)
        for (const back of [0, 1, 2]) if (here >= back) note(all.slice(here - back, here).join(" "), all[here]!);
    }
    const { before, prompt } = rows[place]!;
    const starts = [...prompt.matchAll(/(?<=\s)[\p{L}][\p{L}\p{N}_'-]{3,}/gu)];
    if (!starts.length) return [];
    const word = starts[(at * 7) % starts.length]!;
    const typed = prompt.slice(0, word.index + letters);
    const begun = word[0].slice(0, letters).toLowerCase();
    const said = ["^", ...wordsOf(prompt.slice(0, word.index))];
    const fits = (one: string) => one.startsWith(begun) && one.length > letters + 1;
    const near = Map.groupBy(
      wordsOf(before).filter((one) => fits(one) && one.length > 3),
      String,
    );
    const reply = [...near].sort(([, a], [, b]) => b.length - a.length).map(([one]) => one);
    const known = [said.slice(-2).join(" "), said.at(-1)!].flatMap(often).filter(fits);
    const options = [
      ...new Set([...known.slice(0, 8), ...(letters ? reply.slice(0, 6) : []), ...known, ...often("").filter(fits)]),
    ];
    // By the longest run of words before it that is known; one seen once or twice is no proof, so two more that differ
    const key = [said.slice(-2).join(" "), said.at(-1)!, ""].find((one) =>
      [...(after.get(one) ?? [])].some(([word]) => fits(word)),
    );
    const counts = [...(after.get(key ?? "") ?? [])].filter(([word]) => fits(word)).map(([, count]) => count);
    const share = counts.length ? Math.max(...counts) / (counts.reduce((sum, one) => sum + one, 0) + 2) : 0;
    return [{ before, typed, rest: prompt.slice(word.index + letters), options: options.slice(0, 16), share }];
  });
}

/** The word that is being typed. */
async function words() {
  for (const letters of (process.env.LETTERS ?? "0,1,2").split(",").map(Number)) {
    const all = cut(letters);
    const rest = all.map((one) => one.rest);
    const goesOn = ({ text, p }: Guess) => ({ text: text.slice(letters), p });
    const offered = all.filter(({ options, rest }) => options.some((one) => agreed(one.slice(letters), rest)));
    console.log(
      `\n${letters} letters of a word typed, ${all.length} places; right one offered: ${percent(offered.length, all.length)}`,
    );
    report(
      "most frequent",
      all.map(({ options }) => goesOn({ text: options[0] ?? "", p: 1 })),
      rest,
    );
    await Promise.all(
      Object.entries(MODELS).map(async ([name, model]) => {
        const provider = metered(withModel(openRouter, model));
        const got = await each(all, 12, ({ before, typed, options }) =>
          choose(
            provider,
            {
              "the assistant's last message": end(before),
              "the user is typing": `${typed.slice(0, typed.length - letters)}___`,
            },
            "Which word does the user write in the gap?",
            options,
          ),
        );
        report(name, got.map(goesOn), rest, spentBy(provider));
      }),
    );
  }
}

/** A small language model writes, as the chat's `"byok"` source does; a decision model says whether to show it. */
async function writes() {
  const baseUrl = "https://openrouter.ai/api/v1";
  const model = process.env.WRITER ?? "google/gemini-2.5-flash-lite";
  await Promise.all(
    [0, 2].map(async (letters) => {
      const all = cut(letters);
      const rest = all.map((one) => one.rest);
      await Promise.all(
        Object.entries({
          "start of the reply (as now)": (text: string) => text,
          "end of the reply": (text: string) => end(text, 590),
        }).map(async ([name, context]) => {
          let ms = 0;
          const got = await each(all, 12, async ({ before, typed }) => {
            const messages: GhostMessage[] = before ? [{ role: "assistant", text: context(before) }] : [];
            const from = performance.now();
            const signal = AbortSignal.timeout(15_000);
            const raw = await requestByokSuggestion(
              { api: "openai", baseUrl, apiKey, model },
              { text: typed, messages, signal },
            ).catch(() => "");
            ms += performance.now() - from;
            return { text: cleanSuggestion(typed, raw), p: 1 };
          });
          const title = `\n${letters} letters typed, ${model}, ${name}`;
          report(title, got, rest, `${(ms / all.length).toFixed(0)} ms`);
          await Promise.all(
            Object.entries(MODELS).map(async ([judge, id]) => {
              const provider = metered(withModel(openRouter, id));
              const sure = await each(all, 12, async ({ before, typed }, at) => {
                const { text } = got[at]!;
                if (!text) return { text, p: 0 };
                const first = /^\s*\S+/.exec(text)![0];
                const state = {
                  "the assistant's last message": end(before),
                  "the user is typing": typed,
                  "suggested next": first,
                };
                const question = {
                  type: "noul",
                  instructions: "The user's message goes on with exactly the suggested word.",
                } as const;
                const given = await provider.decide({ state, questions: { fits: question } }).catch(() => null);
                const answer = given?.answers.fits;
                return { text, p: answer && "noul" in answer ? (answer.noul as number) : 0 };
              });
              report(`${title}, shown if ${judge} agrees`, sure, rest, spentBy(provider));
            }),
          );
        }),
      );
    }),
  );
}

/** Both: the writer's next word goes among the words of the statistics, and a decision model picks one. */
async function both() {
  const baseUrl = "https://openrouter.ai/api/v1";
  const model = process.env.WRITER ?? "google/gemini-2.5-flash-lite";
  const all = cut(2);
  const rest = all.map((one) => one.rest);
  const own = all.map(({ typed }) => {
    const here = places.find((place) => rows[place]!.prompt.startsWith(typed))!;
    return rows.slice(Math.max(0, here - 60), here).map(({ prompt }) => prompt);
  });
  const contexts: Record<string, (at: number) => GhostMessage[]> = {
    "the reply's end": (at) => [{ role: "assistant", text: end(all[at]!.before, 590) }],
    "the reply's end and the last 60 prompts": (at) => [
      ...[0, 12, 24, 36, 48].map((from) => ({
        role: "user" as const,
        text: own[at]!.slice(from, from + 12).join("\n"),
      })),
      { role: "assistant", text: end(all[at]!.before, 590) },
    ],
  };
  await Promise.all(
    Object.entries(contexts).map(async ([name, messages]) => {
      let ms = 0;
      const got = await each(all, 12, async ({ typed }, at) => {
        const from = performance.now();
        const ctx = { text: typed, messages: messages(at), signal: AbortSignal.timeout(15_000) };
        const raw = await requestByokSuggestion({ api: "openai", baseUrl, apiKey, model }, ctx).catch(() => "");
        ms += performance.now() - from;
        return { text: cleanSuggestion(typed, raw), p: 1 };
      });
      report(`\n${model} with ${name}`, got, rest, `${(ms / all.length).toFixed(0)} ms`);
      const first = got.map(({ text }) => /^[\p{L}\p{N}_'-]+/u.exec(text)?.[0].toLowerCase() ?? "");
      const begun = all.map(({ typed }) => typed.slice(-2).toLowerCase());
      const options = all.map((one, at) => [
        ...new Set([...(first[at] ? [begun[at]! + first[at]] : []), ...one.options]),
      ]);
      const offered = options.filter((some, at) => some.some((one) => agreed(one.slice(2), rest[at]!)));
      console.log(`   right one among both: ${percent(offered.length, all.length)}`);
      await Promise.all(
        (["google", "jev"] as const).map(async (judge) => {
          const provider = metered(withModel(openRouter, MODELS[judge]));
          const picked = await each(all, 12, async ({ before, typed }, at) => {
            const state = {
              "the assistant's last message": end(before),
              "the user is typing": `${typed.slice(0, -2)}___`,
              ...(name.includes("60") ? { "what the user wrote before": own[at]!.slice(-20) } : {}),
            };
            const { text, p } = await choose(
              provider,
              state,
              "Which word does the user write in the gap?",
              options[at]!,
            );
            // The writer's whole suggestion where its word was picked
            return { text: text === begun[at]! + first[at] ? got[at]!.text : text.slice(2), p };
          });
          report(`${judge} picks, ${name}`, picked, rest, spentBy(provider));
        }),
      );
    }),
  );
}

/** No decision model: the statistics' own certainty, and whether the writer says the same word. */
async function free() {
  for (const letters of [1, 2, 3]) {
    const all = cut(letters);
    const rest = all.map((one) => one.rest);
    const word = ({ options }: Place) => (options[0] ?? "").slice(letters);
    console.log(`\n${letters} letters typed`);
    report(
      "most frequent, p: its share",
      all.map((one) => ({ text: word(one), p: one.share })),
      rest,
    );
    const conn = {
      api: "openai",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey,
      model: "google/gemini-2.5-flash-lite",
    } as const;
    const wrote = await each(all, 20, async ({ before, typed }) => {
      const messages: GhostMessage[] = [{ role: "assistant", text: end(before, 590) }];
      const ctx = { text: typed, messages, signal: AbortSignal.timeout(15_000) };
      return cleanSuggestion(typed, await requestByokSuggestion(conn, ctx).catch(() => ""));
    });
    const first = (text: string) => /^[\p{L}\p{N}_'-]+/u.exec(text)?.[0].toLowerCase() ?? "";
    const same = all.map((one, at) => word(one) !== "" && first(wrote[at]!) === word(one));
    report(
      "both say the same word (then the writer's whole text)",
      all.map((_, at) => ({ text: same[at] ? wrote[at]! : "", p: 1 })),
      rest,
    );
    report(
      "the word, and the writer's text where it goes on from it",
      all.map((one, at) => ({ text: same[at] ? wrote[at]! : word(one), p: same[at] ? 1 : one.share })),
      rest,
    );
    report(
      "the writer's text, else the word",
      all.map((one, at) => ({ text: wrote[at] || word(one), p: 1 })),
      rest,
    );
  }
}

await { past, words, writes, both, free }[process.argv[2] as "past"]();
