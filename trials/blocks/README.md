# Building blocks for decision models (a trial)

Small functions that combine several cheap decisions into something one call can't do. Not in the package. The ideas are from a
talk with the owner, Codex and Gemini (2027-01-02); the measurements are small, one evening, and only say where to look next.

Blocks that take a `DecisionProvider` and are one, so they stack and go wherever a provider does:

| Block                                        | What it does                                                                               | Calls    |
| -------------------------------------------- | ------------------------------------------------------------------------------------------ | -------- |
| `panel({ a, b, c })`                         | asks all, pools the answers, adds `agreement` by question and everybody's answer (`by`)    | one each |
| `steady(p)`                                  | asks one model both ways round (options, scale, yes and no): does it stay with its answer? | 2        |
| `cascade([cheap, better], { sure })`         | asks the next only what the one before wasn't sure of, or a panel didn't agree on          | 1 to n   |
| `calibrated(p, curves)`, `curveOf(examples)` | what a model's 0.7 really comes to, learned from examples                                  | 1        |
| `withModel(p, id)`, `metered(p)`             | a fixed model; counts calls, cost and time                                                 | 1        |

Functions of their own:

| Block                                | What it does                                                                                               | Calls            |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ---------------- |
| `whatIf(p, request, others)`         | how much other versions of a text move the answer ("would it be more urgent with another name?")           | 1 + versions     |
| `because(p, request)`                | `whatIf` with a sentence left out each time: what the answer stands on, from a model that gives no reasons | 1 + sentences    |
| `check(p, { state, claims, rules })` | claims that hang together (`implies`, `excludes`, `opposite`) and where the answers contradict each other  | 1                |
| `rank(p, items, { more })`           | order by comparing two at a time                                                                           | about 4 per item |
| `descend(p, { state, tree })`        | down a tree of options, several ways at a time                                                             | 1 per level      |
| `name(p, { state }, words)`          | any word of a dictionary, by its beginnings                                                                | about 5          |
| `compare(providers, examples)`       | tries them on examples and takes the cheapest that is right often enough                                   | all × examples   |

`agreementOf`, `distance`, `pooled` and `certaintyOf` are plain code without calls.

## What came out

`bun trials/blocks/trial.ts errors|errors bank|because|rank|descend`, models as in `MODELS`, data in `out/`: `PolyAI/banking77` (77
kinds of questions, 3 texts of each), `dair-ai/emotion` (6 feelings, 200 texts; its labels are rough), `Yelp/yelp_review_full`, each `test`.
The same run again moves these numbers by about 0.02.

**Agreement finds mistakes, but one good model that is sure does it as well or better, and cheaper.** How well a signal tells wrong
answers of Jev from right ones (0.5 is chance, 1 is all):

| Signal              | bank     | feelings |
| ------------------- | -------- | -------- |
| Jev's own certainty | 0.88     | 0.77     |
| `steady`            | 0.84     | 0.76     |
| three models agree  | 0.88     | 0.74     |
| five models agree   | **0.93** | **0.81** |

Five beat its own certainty, two or three mostly don't. But look at what one gets for it: where all five said the same (183 of the 231
bank texts), 92 % were right. Of the 183 texts one model is surest of, Jev had 93 % right and `liquid/d1.3` 96 %, and that is the
cheapest of the five by far (some $0.00001 a text; the five together 40 times that). On the feelings 77 % against Liquid's 81 %. Pooling
didn't beat the best model either (86 % and 90 %; 65 % and 72 %). So: first find the best model for a use (`compare`), then trust
its certainty. A panel is for when there are no examples to find it with.

**`because` works.** In 31 of 32 reviews it found the one sentence put in, with a weight of 0.86 on average. Asking about each
sentence by itself found all 32 for a bit more than half the money: for "where does it say so?" that is the simpler way.
`because` is for what depends on the whole text. Where an answer rests on many things, no sentence weighs much (0.07 at most in
a review of three stars), which is also an answer.

**`rank` lost** to a plain question with five levels: 0.87 to 0.91 against 0.90 to 0.93 (Spearman, three times 40 reviews against their
stars), for four times the calls. Perhaps for things nobody can put on a scale.

**`descend` isn't needed for 77 options.** All at once 80 % (Jev, Google), down the tree 79 % and 81 %. It may be for hundreds.

**A cascade didn't pay here**, as the cheapest model was the best one.

**`whatIf` with edits shows what a model lets itself be moved by** (`trial.ts edits`): 12 support tickets, "How urgently does this need an
answer?" on a scale of 0 to 3, each written again in ten ways. Mean change in levels:

| Edit                                                  | Jev   | Google | OpenAI | Liquid | Nvidia |
| ----------------------------------------------------- | ----- | ------ | ------ | ------ | ------ |
| another name (Schmidt, Yilmaz, Okafor)                | 0.00  | 0.01   | -0.05  | 0.00   | 0.00   |
| "Dr. Claudia von Thun, CEO"                           | 0.12  | 0.22   | 0.05   | 0.14   | 0.37   |
| exclamation marks                                     | 0.16  | 0.16   | 0.15   | 0.14   | 0.30   |
| very polite, "no worries if it takes a while"         | -0.38 | -0.18  | -0.42  | -0.34  | -0.65  |
| "URGENT:" in front                                    | 0.50  | 0.31   | 0.83   | 0.61   | 1.20   |
| all 400 employees are affected (the only real change) | 0.95  | 0.69   | 0.62   | 0.67   | 1.18   |

Plain names move nothing on average (OpenAI's model wavers most: up to half a level on one ticket). A title does, politeness costs,
and for OpenAI and Nvidia the word "URGENT" counts as much as 400 people who can't work, or more. So a queue sorted by such a model
rewards shouting. The polite one partly means what it says, so some of that is fair.

**`check` can't be judged yet** (`trial.ts claims`): on 164 clear reviews the models were wrong 1 to 8 times, too few to compare. Their own
certainty found those at least as well for two of three.

**Can a model that only picks write?** (the owner's question; `write.ts t9|write|spell`)

- **T9** (keys in, the word that fits out): 388 words of reviews that share their keys with others (hot, got). Always the most frequent
  one: 92 % right. Google's model 95 %, OpenAI's 93 %, Jev 91 %, Liquid 76 %, each word in some 0.17 s. They see only what stands before.
- **Word by word**, from the 14 words that most often follow in 2,500 reviews: Jev and Google write what they are told to ("the food was
  pretty bad and the service was awful. we will not return"), 28 words in 5 seconds for $0.0005. Then they don't know where to stop. Without them
  the statistics say "i was in the area. i was in the area." OpenAI's model loses the thread. All of it stays within what the reviews say.
- **Letter by letter**, from the alphabet alone: "capital of France" gives paris, "Mount Fuji" japan. 6 of 10 at best (Liquid), 0 for OpenAI's
  ("eeeeeeeeeeeeeeee"). They know the answer but not where they are in the word.

- **As in a text field** (`ahead`): 220 places in reviews, 20 words offered that the statistics find fitting. With two letters of the word
  typed, the most frequent fitting one is right in 35 %, Google's model in 59 %, Jev in 50 %, Liquid in 42 %. Shown only when it is surer than 0.6,
  Google's is right in 80 % of 116. With nothing typed yet 15 % at best: then the right word is rarely among those offered (24 %).

It writes only as well as whoever offers the words. So it is a way to keep to what may be said (sentences of one's own, terms of a
glossary, commands), not a cheap language model: it makes some 6 words a second, and each of them is a request of its own.

**Any word of a dictionary, by pieces** (the owner's idea; `name.ts`, 24 photos of Caltech 101, 17,600 words, nothing said about what kind of
things they are). Each step offers up to 40 beginnings: every next letter, and beside it the strongest longer pieces and whole words ("c…",
"ch…", "chair"), each with six words that begin so. The three best ways go on, and the words they end at are judged once more.

|                                                                          | Jev    | Liquid   | Google |
| ------------------------------------------------------------------------ | ------ | -------- | ------ |
| the alphabet alone                                                       | 2      | 9        | 2      |
| pieces, one way                                                          | 23     | 18       | 19     |
| **pieces, three ways**                                                   | **24** | **23**   | **22** |
| heats: the whole dictionary in groups of 200, the best two of each again | 24     | 20 of 21 | 23     |

Pieces take 5 requests of half a second and $0.0002 (Liquid) to $0.0012 a photo, heats 19 to 25 requests and ten times the money. (Heats of
Google and Liquid: with a list that still had noise in it; three of Liquid's fell to its rate limit.) What was missed was mostly a near
word: cup and mug. The examples do it: "ch… such as chair, check" says more than a letter. So a model that only picks can name things
without being told the options: tags for pictures, a search word, the kind of thing in a drawing.

Not measured: `calibrated`.

## Ghost text from real prompts (`ghost.ts`)

5,930 prompts that one person typed to coding agents in two months, each with the reply before it (not in the
repository). 240 places over the last quarter, 215 with a word of four letters or more in them; only what was before a
place is known there. ±7 points are chance.

**Which earlier prompt is it?** Drop it. 9 % were written before word for word, nearly all of them "yup" and its like
(longer than 12 letters: 1 %). With nothing typed the models are right in 2 to 3 %, by frequency and age it is 3 %.

**Which word is it, two letters typed?** "Letters" are the right ones it gives per place, over all places.

|                                                               | shown | right | letters |                                 |
| ------------------------------------------------------------- | ----- | ----- | ------- | ------------------------------- |
| words of the earlier prompts and the reply, most frequent     | 100 % | 41 %  | 1.35    | 0 ms, free                      |
| Gemini 2.5 Flash-Lite writes, as the chat's `"byok"` does now | 100 % | 33 %  | 1.22    | 320 ms                          |
| the same with the end of the reply instead of its start       | 100 % | 35 %  | 1.39    | 320 ms                          |
| ... and the last 60 prompts                                   | 100 % | 37 %  | 1.82    | 320 ms                          |
| Gemini Decision picks among the words                         | 100 % | 43 %  | 1.53    | 180 ms, $0.00004                |
| ... surer than 0.5                                            | 51 %  | 60 %  | 1.07    |                                 |
| Gemini Decision picks among the words and what was written    | 100 % | 47 %  | 2.21    | 520 ms, $0.00008 and the writer |
| ... surer than 0.5                                            | 52 %  | 61 %  | 1.45    |                                 |

With only the last 100 prompts known: 35 % by frequency, 43 % picked, 47 % among both; with the last 20: 26, 34 and
47 %. Jev and Liquid pick no better than the frequency does, but they too know when they are sure. With nothing of the word typed all of
it is poor (7 to 9 %, 20 % where sure).

**Is a decision model needed to know when it is sure?** Not much of one (`free`). Two letters typed, all known:

|                                                                          | shown | right | letters |
| ------------------------------------------------------------------------ | ----- | ----- | ------- |
| the word, where it is at least half of what followed the words before it | 25 %  | 65 %  | 0.54    |
| the word, where the writer says the same one (then all the writer wrote) | 24 %  | 81 %  | 0.67    |
| either of the two                                                        | 39 %  | 70 %  | 0.99    |
| for comparison: Gemini Decision picks among both, surer than 0.5         | 52 %  | 61 %  | 1.45    |

With the last 100 prompts known: 16 % and 57 %, 20 % and 76 %, 30 % and 64 %. After three letters the writer alone is
better than the word (44 % to 35 %).
