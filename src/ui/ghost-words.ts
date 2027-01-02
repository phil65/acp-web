import type { SettingsStorage } from "./settings.js";

// Keep identifiers and file names together, but leave sentence punctuation behind.
const WORD = /[\p{L}\p{M}\p{N}_]+(?:[.'’-][\p{L}\p{M}\p{N}_]+)*/gu;
const words = (text: string) => text.match(WORD) ?? [];

/** Supply a first letter so even ".ts" can continue the word already being typed. */
export function wordEnd(text: string): string {
  return words("a" + text)[0]!.slice(1);
}

type Entry = { word: string; count: number };
type Counts = Map<string, Map<string, number>>;

function note(counts: Counts, word: string) {
  const key = word.toLowerCase();
  let forms = counts.get(key);
  if (!forms) counts.set(key, (forms = new Map()));
  forms.set(word, (forms.get(word) ?? 0) + 1);
}

/** Count all spellings together, but complete with the most common one that fits the user's case. */
function matching(counts: Counts | undefined, prefix: string): Entry[] {
  const start = prefix.toLowerCase();
  const caps = prefix === prefix.toUpperCase();
  const matches: Entry[] = [];
  for (const [key, forms] of counts ?? []) {
    if (key.length <= start.length || !key.startsWith(start)) continue;
    let count = 0;
    let best = 0;
    const suffix = key.slice(start.length);
    let word = prefix + (caps ? suffix.toUpperCase() : suffix);
    for (const [form, n] of forms) {
      count += n;
      if (n > best && form.startsWith(prefix)) {
        word = form;
        best = n;
      }
    }
    matches.push({ word, count });
  }
  return matches.sort((a, b) => b.count - a.count);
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
      after ??= index(prompts);
      if (previous !== lastReply) {
        reply.clear();
        for (const word of words(lastReply)) note(reply, word);
        previous = lastReply;
      }
      const said = ["^", ...before.slice(-2)].map((s) => s.toLowerCase());
      const pair = said.length > 1 ? matching(after.get(said.slice(-2).join(" ")), prefix) : [];
      const single = matching(after.get(said.at(-1)!), prefix);
      const all = matching(after.get(""), prefix);
      const known = pair.length ? pair : single.length ? single : all;
      // Two unseen alternatives: a word seen just once is never a sure thing.
      const total = 2 + known.reduce((sum, entry) => sum + entry.count, 0);
      const nearby = matching(reply, prefix);
      // A name in the reply beats a weak match with no preceding words in common.
      let best = known[0];
      let share = (best?.count ?? 0) / total;
      if (known === all && share < 0.5 && nearby[0]) {
        best = nearby[0];
        share = (all.find((entry) => entry.word.toLowerCase() === best.word.toLowerCase())?.count ?? 0) / total;
      }
      const suffix = best?.word.slice(prefix.length) ?? "";
      return { prefix, suffix, share, reply: lastReply, pair, single, nearby, all };
    },
  };
}
