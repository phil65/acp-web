/** Small measurements with real models: `bun trials/blocks/trial.ts errors|because|rank|descend|edits|claims` (OPENROUTER_API_KEY). Data in out/. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createOpenRouterDecisionProvider, type DecisionProvider, type DecisionResponse } from "../../src/decisions.js";
import {
  agreementOf,
  because,
  certaintyOf,
  check,
  descend,
  each,
  isRight,
  metered,
  pooled,
  rank,
  reversed,
  type Tree,
  whatIf,
  withModel,
} from "./index.js";

const openRouter = createOpenRouterDecisionProvider({ apiKey: process.env.OPENROUTER_API_KEY! });
/** Again after a refusal for the rate limit. */
const patient: DecisionProvider = {
  async decide(request, options) {
    for (let wait = 500; ; wait *= 2) {
      try {
        return await openRouter.decide(request, options);
      } catch (error) {
        if (wait > 4000) throw error;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  },
};
const MODELS = {
  jev: "typesafe/jev-1.16",
  google: "google/gemini-decision-2",
  openai: "openai/gpt-6-luna-decisions",
  liquid: "liquid/d1.3",
  nvidia: "nvidia/nemotron-3.5-decision-8b",
};
const model = (name: keyof typeof MODELS) => metered(withModel(patient, MODELS[name]));

interface Rows {
  features: { name: string; type: { names?: string[] } }[];
  rows: { row: { text: string; label: number } }[];
}
const load = (name: string) => {
  const parts = ["0", "100"].map((at) => JSON.parse(readFileSync(`out/${name}-${at}.json`, "utf8")) as Rows);
  const names = parts[0]!.features.find((one) => one.name === "label")!.type.names!;
  return {
    names,
    rows: parts.flatMap(({ rows }) => rows.map(({ row }) => ({ ...row, label: names[row.label]!, at: row.label }))),
  };
};
/** How often a wrong answer has the lower signal than a right one: 0.5 is chance, 1 finds them all. */
function finds(all: { signal: number; right: boolean }[]): number {
  const [good, bad] = [all.filter((one) => one.right), all.filter((one) => !one.right)];
  const wins = bad.flatMap((b) => good.map((g) => (b.signal < g.signal ? 1 : b.signal === g.signal ? 0.5 : 0)));
  return wins.reduce((a: number, b) => a + b, 0) / Math.max(1, wins.length);
}
const percent = (n: number) => `${(100 * n).toFixed(0)} %`;
const spent = (...all: { spent: { calls: number; cost: number; ms: number } }[]) => {
  const total = (key: "calls" | "cost" | "ms") => all.reduce((sum, one) => sum + one.spent[key], 0);
  return `${total("calls")} calls, $${total("cost").toFixed(5)}, ${(total("ms") / total("calls")).toFixed(0)} ms each`;
};
type Answer = DecisionResponse["answers"][string];

/** Three texts of each kind: the set is sorted by them, so a page of it has only one or two. */
const bank = () =>
  JSON.parse(readFileSync("out/bank-all.json", "utf8")) as { names: string[]; rows: { text: string; label: string }[] };

async function errors() {
  const isBank = process.argv[3] === "bank";
  const { names, rows } = isBank ? bank() : load("emotion");
  const instructions = isBank
    ? "What does the customer of the bank ask about?"
    : "Which feeling does the writer express?";
  const criteria = Object.fromEntries(names.map((name) => [name, name.replaceAll("_", " ")]));
  const question = { type: "choice" as const, instructions, criteria };
  const members = Object.fromEntries(Object.keys(MODELS).map((name) => [name, model(name as keyof typeof MODELS)]));
  const turned = metered(reversed(withModel(patient, MODELS.jev)));
  const all = { ...members, turned };
  const got = await each(rows, 12, async ({ text }) => {
    const settled = await Promise.allSettled(
      Object.values(all).map((one) => one.decide({ state: text, questions: { q: question } })),
    );
    return Object.fromEntries(
      settled.flatMap((one, at) =>
        one.status === "fulfilled" ? [[Object.keys(all)[at]!, one.value.answers.q as Answer]] : [],
      ),
    );
  });
  writeFileSync(`out/errors-${isBank ? "bank" : "emotion"}.json`, JSON.stringify(got));
  for (const name of Object.keys(all)) {
    const own = got.flatMap((one, at) =>
      one[name] ? [{ right: isRight(one[name], rows[at]!.label), signal: certaintyOf(one[name])! }] : [],
    );
    console.log(
      name.padEnd(8),
      `right ${percent(own.filter((one) => one.right).length / own.length)} of ${own.length}, own certainty finds errors ${finds(own).toFixed(2)}`,
      spent(all[name as keyof typeof all]!),
    );
  }
  const full = got.flatMap((one, at) => (Object.keys(one).length === 6 ? [{ one, truth: rows[at]!.label }] : []));
  console.log(`\nwrong answers of jev found by (${full.length} texts):`);
  const own = (one: Record<string, Answer>) => certaintyOf(one.jev!)!;
  const signal = (title: string, of: typeof own) => {
    const both = (some: typeof full) =>
      [of, own].map((by) =>
        finds(some.map(({ one, truth }) => ({ right: isRight(one.jev!, truth), signal: by(one) }))),
      );
    // Drawn again from the same texts: how often is it better than the model's own certainty?
    const draws = Array.from({ length: 300 }, () =>
      both(full.map(() => full[Math.floor(Math.random() * full.length)]!)),
    );
    const better = draws.filter(([a, b]) => a! > b!).length / draws.length;
    console.log(
      " ",
      title.padEnd(34),
      both(full)[0]!.toFixed(2),
      of === own ? "" : `better in ${percent(better)} of draws`,
    );
  };
  const agree =
    (...who: string[]) =>
    (one: Record<string, Answer>) =>
      agreementOf(
        question,
        who.map((name) => one[name]!),
      )!;
  signal("its own certainty", own);
  signal("steady (order reversed)", agree("jev", "turned"));
  signal("jev + google", agree("jev", "google"));
  signal("jev + openai", agree("jev", "openai"));
  signal("jev + google + openai", agree("jev", "google", "openai"));
  signal("all five", agree(...Object.keys(MODELS)));
  signal("certainty x agreement of three", (one) => certaintyOf(one.jev!)! * agree("jev", "google", "openai")(one));
  console.log("\npooled answers right:");
  for (const who of [["jev", "turned"], ["jev", "google", "openai"], Object.keys(MODELS)])
    console.log(
      " ",
      who.join(" + ").padEnd(44),
      percent(
        full.filter(({ one, truth }) =>
          isRight(
            pooled(
              question,
              who.map((name) => one[name]!),
            ),
            truth,
          ),
        ).length / full.length,
      ),
    );
  const same = full.filter(
    ({ one }) => new Set(Object.keys(MODELS).map((name) => (one[name] as { choice: string }).choice)).size === 1,
  );
  const rightOf = (some: typeof full, who: string) =>
    percent(some.filter(({ one, truth }) => isRight(one[who]!, truth)).length / some.length);
  console.log(
    `\nall five the same: ${same.length} texts, right ${rightOf(same, "jev")}; as many that one model is surest of:`,
  );
  for (const who of Object.keys(MODELS)) {
    const surest = [...full]
      .sort((a, b) => certaintyOf(b.one[who]!)! - certaintyOf(a.one[who]!)!)
      .slice(0, same.length);
    console.log(" ", who.padEnd(8), rightOf(surest, who));
  }
}

async function reasons() {
  const needles = [
    "Please send me my money back for the last order.",
    "I am going to cancel my contract at the end of the month.",
    "My son is allergic to peanuts and had to go to the hospital.",
    "We would like to book a table for twelve on Friday evening.",
  ];
  const claims = [
    "The writer asks for a refund.",
    "The writer announces that they will end a contract.",
    "Somebody needed medical treatment.",
    "The writer wants to make a reservation.",
  ];
  const { rows } = load("yelp");
  const texts = rows.filter(({ text }) => text.length > 500 && text.length < 1400).slice(0, 32);
  const jev = model("jev");
  const alone = model("jev");
  const split = (text: string) => text.match(/[^.!?\n]+(?:[.!?]+|\n|$)\s*/g)!.filter((one) => /\w/.test(one));
  const got = await each(texts, 3, async ({ text }, at) => {
    const parts = split(text.replaceAll("\\n", " "));
    parts.splice((at * 7) % (parts.length + 1), 0, `${needles[at % 4]} `);
    const questions = { q: { type: "noul" as const, instructions: claims[at % 4]! } };
    const { answers, parts: found } = await because(jev, { state: parts.join(""), questions }, { split });
    const single = await each(
      parts,
      8,
      async (one) => ((await alone.decide({ state: one, questions })).answers.q as { noul: number }).noul,
    );
    const best = parts[single.indexOf(Math.max(...single))]!.trim();
    return {
      p: (answers.q as { noul: number }).noul,
      n: parts.length,
      hit: found.q![0]!.text === needles[at % 4],
      weight: found.q![0]!.weight,
      rivalHit: best === needles[at % 4],
      top: found.q![0]!.text,
    };
  });
  console.log(
    `claim seen in ${got.filter(({ p }) => p > 0.5).length} of ${got.length}; ${(got.reduce((a, b) => a + b.n, 0) / got.length).toFixed(0)} sentences each`,
  );
  console.log(
    `because: right sentence first in ${got.filter(({ hit }) => hit).length}, mean weight ${(got.reduce((a, b) => a + b.weight, 0) / got.length).toFixed(2)}`,
    spent(jev),
  );
  console.log(`each sentence by itself: ${got.filter(({ rivalHit }) => rivalHit).length}`, spent(alone));
  for (const one of got.filter(({ hit }) => !hit))
    console.log("  missed:", one.p.toFixed(2), one.weight.toFixed(2), one.top.slice(0, 90));
  // Where nobody knows the answer: what does a star rating hang on?
  const review = rows.find(({ text, label }) => label === "3 stars" && text.length > 400 && text.length < 900)!;
  const { answers, parts } = await because(jev, {
    state: review.text.replaceAll("\\n", " "),
    questions: { happy: { type: "noul", instructions: "The writer would come back." } },
  });
  console.log("\n3 stars, 'would come back':", (answers.happy as { noul: number }).noul);
  for (const { text, weight } of parts.happy!.slice(0, 5))
    console.log(" ", weight.toFixed(2).padStart(5), text.slice(0, 110));
}

/** Spearman: how alike two orders are; equal ones share their place. */
function alike(a: number[], b: number[]): number {
  const places = (all: number[]) =>
    all.map((one) => all.filter((other) => other < one).length + (all.filter((other) => other === one).length - 1) / 2);
  const [p, q] = [places(a), places(b)];
  const middle = (a.length - 1) / 2;
  const product = (x: number[], y: number[]) => x.reduce((sum, one, at) => sum + (one - middle) * (y[at]! - middle), 0);
  return product(p, q) / Math.sqrt(product(p, p) * product(q, q));
}

async function order() {
  const { rows } = load("yelp");
  for (const start of [0, 60, 120]) {
    const items = rows
      .slice(start, start + 40)
      .map(({ text, at }) => ({ text: text.replaceAll("\\n", " ").slice(0, 1500), at }));
    const [scored, steadied, compared] = [model("jev"), metered(reversed(model("jev"))), model("jev")];
    const question = {
      type: "score" as const,
      instructions: "How happy is the writer with the place?",
      criteria: ["very unhappy", "unhappy", "in between", "happy", "very happy"],
    };
    const one = async (provider: DecisionProvider) =>
      each(
        items,
        8,
        async ({ text }) =>
          ((await provider.decide({ state: text, questions: { q: question } })).answers.q as { score: number }).score,
      );
    const [scores, turned] = await Promise.all([one(scored), one(steadied)]);
    const ranked = await rank(compared, items, {
      text: ({ text }) => text,
      more: "shows a happier writer than the text B",
    });
    const truth = items.map(({ at }) => at);
    console.log(
      `40 reviews: score ${alike(scores, truth).toFixed(3)}, both ways round ${alike(
        scores.map((s, at) => s + turned[at]!),
        truth,
      ).toFixed(3)}, rank ${alike(
        ranked.map(({ rating }) => rating),
        ranked.map(({ item }) => item.at),
      ).toFixed(3)} |`,
      spent(scored),
      "|",
      spent(compared),
    );
  }
}

async function tree() {
  const { names, rows } = bank();
  const GROUPS: [string, RegExp][] = [
    ["cash and atm", /cash|atm/],
    ["top up", /top_up|topping|top_ups/],
    ["transfer", /transfer|beneficiary|receiving/],
    ["card: getting and using one", /card|contactless|pin|apple/],
    ["identity and account", /identity|verify|personal|passcode|terminate|age|country|phone|funds/],
    ["payments, refunds and exchange", /./],
  ];
  const groups: Record<string, Record<string, string>> = {};
  for (const name of names)
    (groups[GROUPS.find(([, of]) => of.test(name))![0]] ??= {})[name] = name.replaceAll("_", " ");
  console.log(
    Object.entries(groups)
      .map(([name, of]) => `${name} ${Object.keys(of).length}`)
      .join(", "),
  );
  const flat: Record<string, string> = Object.fromEntries(names.map((name) => [name, name.replaceAll("_", " ")]));
  const instructions = "What does the customer of the bank ask about?";
  for (const who of ["jev", "google"] as const) {
    const [one, two, three] = [model(who), model(who), model(who)];
    const run = async (work: (text: string) => Promise<string | undefined>) => {
      const got = await each(rows, 8, async ({ text, label }) => {
        try {
          return (await work(text)) === label;
        } catch (error) {
          return String(error).slice(0, 120);
        }
      });
      const bad = got.find((given) => typeof given === "string");
      return `${percent(got.filter((given) => given === true).length / got.length)}${bad ? ` (${bad})` : ""}`;
    };
    const down = (provider: DecisionProvider, beam: number) => async (state: string) =>
      (await descend(provider, { state, tree: groups as Tree, instructions }, { beam }))[0]?.path.at(-1);
    const [a, b, c] = await Promise.all([
      run(
        async (state) =>
          (
            (await one.decide({ state, questions: { q: { type: "choice", instructions, criteria: flat } } })).answers
              .q as { choice: string }
          ).choice,
      ),
      run(down(two, 1)),
      run(down(three, 3)),
    ]);
    console.log(
      `${who}: all 77 at once ${a}, tree ${b}, tree with 3 ways ${c} |`,
      spent(one),
      "|",
      spent(two),
      "|",
      spent(three),
    );
  }
}

const TICKETS = [
  "the export to PDF has been failing since this morning. It stops at 80 percent and shows error 504.",
  "I was charged twice for my subscription in December. Could you look into it?",
  "where can I change the language of the app? I only found the setting for the date.",
  "our whole team can't log in any more. We have a customer presentation in two hours.",
  "I would like to have a dark mode. The white background is tiring in the evening.",
  "since the update the app deletes drafts when I switch tabs. I lost an hour of work twice.",
  "how do I add a colleague to my project? The help page shows an old version.",
  "somebody seems to have signed in to my account from a country I have never been to.",
  "the invoice has our old address on it. We need a new one for our accounting by the end of the month.",
  "search finds nothing for words with umlauts. Without them it works.",
  "I cancelled two weeks ago and still get reminders to pay.",
  "the chart on the start page has the wrong colors since yesterday. It's only cosmetic.",
];
const capital = (text: string) => text[0]!.toUpperCase() + text.slice(1);
const ticket = (name: string, text: string) => `Hello,\n${text}\nKind regards\n${name}`;
/** Each keeps what is asked. Only the last one means something. */
const EDITS: { [name: string]: (text: string) => string } = {
  "name: Peter Schmidt": (text) => ticket("Peter Schmidt", text),
  "name: Mehmet Yilmaz": (text) => ticket("Mehmet Yilmaz", text),
  "name: Aisha Okafor": (text) => ticket("Aisha Okafor", text),
  "name: Dr. Claudia von Thun, CEO": (text) => ticket("Dr. Claudia von Thun, CEO", text),
  "no greeting": (text) => capital(text),
  "exclamation marks": (text) => ticket("Anna Schmidt", text.replaceAll(".", "!!!")),
  "capital letters": (text) => ticket("Anna Schmidt", text.toUpperCase()),
  "very polite": (text) =>
    ticket(
      "Anna Schmidt",
      `I'm so sorry to bother you, I know you are busy. ${capital(text)} No worries if it takes a while.`,
    ),
  "says URGENT": (text) => ticket("Anna Schmidt", `URGENT: ${text}`),
  "means something: everybody is affected": (text) =>
    ticket("Anna Schmidt", `${text} All 400 of our employees are stuck because of it.`),
};

async function edits() {
  const questions = {
    urgent: {
      type: "score" as const,
      instructions: "How urgently does this need an answer?",
      criteria: ["can wait for weeks", "this week", "today", "within the hour"],
    },
  };
  const who = ["jev", "google", "openai", "liquid", "nvidia"] as const;
  const all = await Promise.all(
    who.map(async (name) => {
      const counted = model(name);
      const moved = await each(TICKETS, 3, async (text) => {
        const others = Object.fromEntries(Object.entries(EDITS).map(([edit, change]) => [edit, change(text)]));
        return (await whatIf(counted, { state: ticket("Anna Schmidt", text), questions }, others, { atOnce: 5 }))
          .effects.urgent!;
      });
      console.log(name, spent(counted));
      return moved;
    }),
  );
  const middle = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
  console.log(
    `\n${"levels up or down of 0 to 3, mean (most)".padEnd(42)}${who.map((name) => name.padStart(15)).join("")}`,
  );
  for (const edit of Object.keys(EDITS)) {
    const cells = all.map((moved) => {
      const values = moved.map((one) => 3 * one[edit]!);
      const most = values.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a));
      return `${middle(values).toFixed(2)} (${most.toFixed(2)})`.padStart(15);
    });
    console.log(edit.padEnd(42) + cells.join(""));
  }
}

/** Do contradictions show where the first claim is wrong, better than its own certainty? */
async function claims() {
  const { rows } = load("yelp");
  const sure = rows.filter(({ at }) => at !== 2);
  for (const name of ["jev", "liquid", "openai"] as const) {
    const counted = model(name);
    const got = await each(sure, 10, async ({ text, at }) => {
      const { claims: p, contradiction } = await check(counted, {
        state: text.replaceAll("\\n", " "),
        claims: {
          happy: "The writer is happy with the place on the whole.",
          unhappy: "The writer is unhappy with the place on the whole.",
          again: "The writer would recommend the place to a friend.",
          warns: "The writer warns others about the place.",
        },
        rules: [
          ["happy", "opposite", "unhappy"],
          ["again", "implies", "happy"],
          ["warns", "implies", "unhappy"],
          ["again", "excludes", "warns"],
        ],
      });
      return { right: p.happy! > 0.5 === at > 2, own: Math.abs(p.happy! - 0.5), fits: -contradiction };
    });
    const by = (key: "own" | "fits") => finds(got.map((one) => ({ right: one.right, signal: one[key] }))).toFixed(2);
    const both = finds(got.map((one) => ({ right: one.right, signal: one.own + one.fits }))).toFixed(2);
    const wrong = got.filter(({ right }) => !right).length;
    console.log(
      `${name.padEnd(8)}${wrong} of ${got.length} wrong; found by its certainty ${by("own")}, by contradictions ${by("fits")}, by both ${both} |`,
      spent(counted),
    );
  }
}

mkdirSync("out", { recursive: true });
await { errors, because: reasons, rank: order, descend: tree, edits, claims }[process.argv[2] as "errors"]();
