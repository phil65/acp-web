/** How far apart two answers to the same question are, and what several of them say together. Plain code, no calls. */
import type { DecisionAnswer, DecisionQuestion } from "../../src/decisions.js";

type Numbers = { readonly [name: string]: number | undefined };
const sum = (all: readonly number[]) => all.reduce((a, b) => a + b, 0);
const mean = (all: readonly number[]) => sum(all) / all.length;
const keysOf = (...all: Numbers[]) => [...new Set(all.flatMap((one) => Object.keys(one)))];

/** By option, or by level of a scale. An answer without probabilities is taken as sure of itself. */
export function probabilitiesOf(answer: DecisionAnswer): Numbers | undefined {
  if (answer.type === "noul") return { true: answer.noul, false: 1 - answer.noul };
  if (answer.type === "choice") return answer.probabilities ?? { [answer.choice]: 1 };
  if (answer.type === "multi_choice")
    return answer.probabilities ?? Object.fromEntries(answer.choices.map((one) => [one, 1]));
  return answer.type === "score" ? answer.probabilities : undefined;
}

const words = (text: unknown) =>
  String(text)
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

function shared(a: readonly string[], b: readonly string[]): number {
  if (!a.length && !b.length) return 1;
  const left = [...b];
  const both = a.filter((one) => {
    const at = left.indexOf(one);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
  return (2 * both.length) / (a.length + b.length);
}

/** 0: the same, 1: as far apart as can be. None when they can't be compared, as with a refusal. */
export function distance(question: DecisionQuestion, a: DecisionAnswer, b: DecisionAnswer): number | undefined {
  if (a.type === "refusal" || b.type === "refusal") return undefined;
  if (a.type === "noul" && b.type === "noul") return Math.abs(a.noul - b.noul);
  if (a.type === "score" && b.type === "score" && question.type === "score") {
    const top = Math.max(1, question.criteria.length - 1);
    if (!a.probabilities || !b.probabilities) return Math.abs(a.score - b.score) / top;
    // What has to be moved from one level to the next: 0 against 4 is further than 0 against 1
    let [ahead, moved] = [0, 0];
    for (let level = 0; level < top; level++) {
      ahead += (a.probabilities[level] ?? 0) - (b.probabilities[level] ?? 0);
      moved += Math.abs(ahead);
    }
    return moved / top;
  }
  const [p, q] = [probabilitiesOf(a), probabilitiesOf(b)];
  if (p && q) {
    const keys = keysOf(p, q);
    const apart = sum(keys.map((key) => Math.abs((p[key] ?? 0) - (q[key] ?? 0))));
    return a.type === "choice" ? apart / 2 : apart / Math.max(1, keys.length);
  }
  if (a.type === "box" && b.type === "box") {
    const size = (box: typeof a.box) => Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);
    const both = size({
      left: Math.max(a.box.left, b.box.left),
      right: Math.min(a.box.right, b.box.right),
      top: Math.max(a.box.top, b.box.top),
      bottom: Math.min(a.box.bottom, b.box.bottom),
    });
    return 1 - both / (size(a.box) + size(b.box) - both || 1);
  }
  if (!("value" in a) || !("value" in b) || a.type !== b.type) return undefined;
  if (a.value === null || b.value === null) return a.value === b.value ? 0 : 1;
  if (typeof a.value === "number" && typeof b.value === "number")
    return Math.abs(a.value - b.value) / Math.max(Math.abs(a.value), Math.abs(b.value), 1e-9);
  if (Array.isArray(a.value) && Array.isArray(b.value))
    return 1 - shared(a.value.map(String).sort(), b.value.map(String).sort());
  return 1 - shared(words(a.value), words(b.value));
}

/** 1: all say the same. Not how probable it is that they are right: models share mistakes. */
export function agreementOf(question: DecisionQuestion, answers: readonly DecisionAnswer[]): number | undefined {
  const all = answers.flatMap((a, at) => answers.slice(at + 1).flatMap((b) => distance(question, a, b) ?? []));
  return all.length ? 1 - mean(all) : undefined;
}

/** How sure an answer is of itself, 0 to 1. */
export function certaintyOf(answer: DecisionAnswer): number | undefined {
  if (answer.type === "refusal") return 0;
  const all = Object.values(probabilitiesOf(answer) ?? {}).filter((one) => one !== undefined);
  if (answer.type === "multi_choice") return all.length ? Math.min(...all.map((p) => Math.max(p, 1 - p))) : undefined;
  return all.length ? Math.max(...all) : answer.confidence;
}

/** One answer of several: the mean of the judgments; of values the one that is closest to the others. */
export function pooled(question: DecisionQuestion, answers: readonly DecisionAnswer[]): DecisionAnswer {
  const given = answers.filter((one) => one.type !== "refusal");
  const [first] = given;
  if (!first || given.length === 1) return first ?? { type: "refusal" };
  const spread = given.map((one) => probabilitiesOf(one));
  const together = () => {
    const all = spread.filter((one) => one !== undefined);
    return Object.fromEntries(keysOf(...all).map((key) => [key, mean(all.map((one) => one[key] ?? 0))]));
  };
  if (first.type === "noul") return { type: "noul", noul: together().true ?? 0.5 };
  if (first.type === "choice") {
    const probabilities = together();
    const choice = Object.entries(probabilities).sort(([, a], [, b]) => b - a)[0]![0];
    return { type: "choice", choice, probabilities };
  }
  if (first.type === "multi_choice") {
    const probabilities = together();
    const choices = Object.keys(probabilities).filter((key) => probabilities[key]! > 0.5);
    return { type: "multi_choice", choices, probabilities };
  }
  if (first.type === "score") {
    const score = mean(given.flatMap((one) => (one.type === "score" ? one.score : [])));
    return { type: "score", score, ...(spread.every(Boolean) && { probabilities: together() }) };
  }
  const far = (one: DecisionAnswer) => sum(given.map((other) => distance(question, one, other) ?? 1));
  return given.reduce((best, one) => (far(one) < far(best) ? one : best));
}
