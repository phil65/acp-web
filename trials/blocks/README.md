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

Not measured: `check`, `calibrated`, `whatIf` with edits.
