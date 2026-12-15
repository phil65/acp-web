import type { QuotaMeter, QuotaPool, Usage, UsageState } from "../protocol.js";
import { quotaPoolUrl } from "../quota.js";

/** 950 -> "950", 12_300 -> "12K", 1_250_000 -> "1.3M". */
export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

export function formatCost({ amount, currency }: { amount: number; currency: string }): string {
  const digits = amount >= 0.01 ? amount.toFixed(2) : amount === 0 ? "0" : amount.toPrecision(2);
  return currency === "USD" ? `$${digits}` : `${digits} ${currency}`;
}

function formatAmount(value: number, unit?: string | null): string {
  if (unit && /^[A-Z]{3}$/.test(unit)) return formatCost({ amount: value, currency: unit });
  const n = Number.isInteger(value) ? String(value) : value.toFixed(2);
  return unit ? `${n} ${unit}` : n;
}

/** One meter as text: "42% used", "71.3% used, $14.35 left", "3 of 1000 requests". */
export function describeMeter(m: QuotaMeter): string {
  const left = m.remaining != null ? `${formatAmount(m.remaining, m.unit)} left` : "";
  if (m.usedPercent != null) return [`${+m.usedPercent.toFixed(1)}% used`, left].filter(Boolean).join(", ");
  if (left) return left;
  if (m.used != null && m.limit != null) return `${formatAmount(m.used, m.unit)} of ${formatAmount(m.limit, m.unit)}`;
  if (m.used != null) return `${formatAmount(m.used, m.unit)} used`;
  return "";
}

/** Short quota summary: an exhausted pool, else the most used meter, else what is left. */
export function quotaSummary(pools: readonly QuotaPool[]): string {
  const exhausted = pools.find((p) => p.state === "exhausted");
  if (exhausted) return `${exhausted.label ?? exhausted.poolId} exhausted`;
  let best: { pool: QuotaPool; percent: number } | null = null;
  for (const pool of pools) {
    for (const m of pool.meters ?? []) {
      if (m.usedPercent != null && (!best || m.usedPercent > best.percent)) best = { pool, percent: m.usedPercent };
    }
  }
  if (best) return `${best.pool.label ?? best.pool.poolId} ${Math.round(best.percent)}%`;
  for (const pool of pools) {
    const m = (pool.meters ?? []).find((meter) => meter.remaining != null);
    if (m) return `${pool.label ?? pool.poolId}: ${formatAmount(m.remaining!, m.unit)} left`;
  }
  return "";
}

/**
 * Input and output as "↑1200 / ↓340", or the total alone when they do not account for it: the
 * agent does not split it, or only some of the calls added up here were split.
 */
function tokenCounts(u: Usage): string {
  return u.inputTokens != null && u.outputTokens != null && u.inputTokens + u.outputTokens >= u.totalTokens
    ? `↑${u.inputTokens} / ↓${u.outputTokens}`
    : String(u.totalTokens);
}

/** A turn's tokens: "↑1200 / ↓340 tokens (80 reasoning, 900 cached)". */
export function formatTurnUsage(u: Usage, unit = "tokens"): string {
  const extra: string[] = [];
  if (u.thoughtTokens) extra.push(`${u.thoughtTokens} reasoning`);
  if (u.cachedReadTokens) extra.push(`${u.cachedReadTokens} cached`);
  return `${tokenCounts(u)} ${unit}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}

/**
 * The usage page to offer next to the quota summary: an exhausted pool's, else the first pool
 * that has one. Web links only (`quotaPoolUrl`).
 */
export function quotaPage(pools: readonly QuotaPool[]): { url: string; label: string } | null {
  const linked = pools.filter((p) => quotaPoolUrl(p));
  const pool = linked.find((p) => p.state === "exhausted") ?? linked[0];
  return pool ? { url: quotaPoolUrl(pool)!, label: pool.label ?? pool.poolId } : null;
}

/**
 * The composer's usage line: the last turn's tokens · context used / window · session cost ·
 * quota, with a longer explanation for its tooltip.
 */
export function usageLine(
  lastTurn: Usage | null,
  context: UsageState | null,
  pools: readonly QuotaPool[],
): { text: string; title: string } {
  const parts: string[] = [];
  const titles: string[] = [];
  if (lastTurn) parts.push(`${tokenCounts(lastTurn)} tok`);
  const used = context?.used ?? null;
  const size = context?.size ?? null;
  if (used != null && size != null) {
    parts.push(`${formatTokenCount(used)} / ${formatTokenCount(size)} ctx`);
    titles.push(`Context: ${used} of ${size} tokens`);
  } else if (used != null) {
    parts.push(`${formatTokenCount(used)} ctx`);
    titles.push(`Context: ${used} tokens (window unknown)`);
  }
  if (context?.cost) {
    parts.push(formatCost(context.cost));
    titles.push(`Session cost so far: ${formatCost(context.cost)}`);
  }
  const total = context?.cumulativeUsage;
  if (total) titles.push(`Session tokens so far: ${formatTurnUsage(total)}`);
  const summary = pools.length ? quotaSummary(pools) : "";
  if (summary) {
    parts.push(summary);
    for (const pool of pools) {
      const name = pool.label ?? pool.poolId;
      const meters = (pool.meters ?? [])
        .map((m) => `${m.label ?? m.meterId}: ${describeMeter(m)}`)
        .filter(Boolean);
      const state = pool.state && pool.state !== "available" ? ` (${pool.state})` : "";
      const detail = meters.length ? meters.join("; ") : (pool.description ?? "");
      titles.push(`${name}${state}${detail ? ` — ${detail}` : ""}`);
    }
  }
  return { text: parts.join(" · "), title: titles.join("\n") };
}
