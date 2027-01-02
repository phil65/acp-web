import type { SettingsStorage } from "./settings.js";

// Keep identifiers and file names together, but leave sentence punctuation behind.
const WORD = /[\p{L}\p{M}\p{N}_]+(?:[.'’-][\p{L}\p{M}\p{N}_]+)*/gu;
const words = (text: string) => text.match(WORD) ?? [];

/** Supply a first letter so even ".ts" can continue the word already being typed. */
export function wordEnd(text: string): string {
  return words("a" + text)[0]!.slice(1);
}

type Entry = { word: string; count: number };
type Counts = Map<string, Entry>;

function note(counts: Counts, word: string) {
  const key = word.toLowerCase();
  const entry = counts.get(key);
  if (entry) entry.count++;
  else counts.set(key, { word, count: 1 });
}

/** What followed each pair of words, each single word, and what was said at all. */
function index(prompts: string[]) {
  const after = new Map<string, Counts>();
  for (const prompt of prompts) {
    let pair = "^";
    let last = "^";
    for (const word of words(prompt)) {
      for (const key of pair === last ? ["", last] : ["", last, pair]) {
        let counts = after.get(key);
        if (!counts) after.set(key, (counts = new Map()));
        note(counts, word);
      }
      pair = last + " " + word.toLowerCase();
      last = word.toLowerCase();
    }
  }
  return after;
}

const LIMIT = 200;

export interface WordGuess {
  prefix: string;
  suffix: string;
  share: number;
  reply: string;
  pair: Entry[];
  single: Entry[];
  nearby: Entry[];
  all: Entry[];
}

export function ghostWords(storage?: SettingsStorage | null, key = "") {
  let prompts: string[] = [];
  try {
    const saved: unknown = JSON.parse(storage?.getItem(key) ?? "[]");
    if (Array.isArray(saved)) prompts = saved.filter((s) => typeof s === "string").slice(-LIMIT);
  } catch {
    // No readable history.
  }
  let after: ReturnType<typeof index> | undefined;
  let previous = "";
  const reply: Counts = new Map();

  return {
    learn(prompt: string) {
      prompts.push(prompt);
      if (prompts.length > LIMIT) prompts.shift();
      after = undefined;
      try {
        storage?.setItem(key, JSON.stringify(prompts));
      } catch {
        // Storage full or blocked: keep learning on this page.
      }
    },
    suggest(text: string, lastReply: string): WordGuess | undefined {
      const before = words(text);
      const prefix = (before.pop() ?? "") + (text.match(/[.'’-]$/)?.[0] ?? "");
      if (!text.endsWith(prefix) || !/\p{L}.*\p{L}/u.test(prefix)) return;
      const start = prefix.toLowerCase();
      const fits = (counts?: Counts) => {
        const matches = [];
        for (const [key, entry] of counts ?? []) {
          if (key.length > start.length && key.startsWith(start)) matches.push(entry);
        }
        return matches.sort((a, b) => b.count - a.count);
      };

      after ??= index(prompts);
      if (previous !== lastReply) {
        reply.clear();
        for (const word of words(lastReply)) note(reply, word);
        previous = lastReply;
      }
      const said = ["^", ...before.slice(-2)].map((s) => s.toLowerCase());
      const pair = said.length > 1 ? fits(after.get(said.slice(-2).join(" "))) : [];
      const single = fits(after.get(said.at(-1)!));
      const all = fits(after.get(""));
      const known = pair.length ? pair : single.length ? single : all;
      // Two unseen alternatives: a word seen just once is never a sure thing.
      const total = 2 + known.reduce((sum, entry) => sum + entry.count, 0);
      const nearby = fits(reply);
      // A name in the reply beats a weak match with no preceding words in common.
      let best = known[0];
      let share = (best?.count ?? 0) / total;
      if (known === all && share < 0.5 && nearby[0]) {
        best = nearby[0];
        share = (after.get("")?.get(best.word.toLowerCase())?.count ?? 0) / total;
      }
      const suffix = best?.word.slice(prefix.length) ?? "";
      return { prefix, suffix, share, reply: lastReply, pair, single, nearby, all };
    },
  };
}
