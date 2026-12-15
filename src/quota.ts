/**
 * Quota status of a model API, as ACP quota pools (`quota/status`, **UNSTABLE**).
 *
 * Only OpenRouter reports quota a browser can read with the user's own key: `GET /key` (the key's
 * limit, the budgets enforced for it, free-model requests) and `GET /credits` (the account's
 * credits and usage). OpenAI, Anthropic and Gemini have no such endpoint for an API key, so the
 * BYOK agent advertises no quota for them. For another source, pass your own `QuotaSource`.
 *
 * The mapping follows the RFD's rules: amounts in USD as the API reports them, a value the API
 * doesn't report stays absent, nothing is guessed.
 */

import type { FetchLike, QuotaMeter, QuotaPool } from "./protocol.js";

export interface FetchQuotaOptions {
  /** API base URL, e.g. `https://openrouter.ai/api/v1`. */
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  fetch?: FetchLike;
  signal?: AbortSignal;
}

/** Your own quota source: the pools of a `quota/status` snapshot, in display order. */
export type QuotaSource = (options: FetchQuotaOptions & { fetch: FetchLike }) => Promise<QuotaPool[]>;

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function num(v: unknown): number | undefined {
  const n = typeof v === "string" ? (v.trim() ? Number(v) : Number.NaN) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

/** USD amounts: 12 significant digits hide float noise (`406.54343450199997`). */
function usd(n: number): number {
  return Number(n.toPrecision(12));
}

function percent(used: number, limit: number): number | undefined {
  return limit > 0 ? Math.round((used / limit) * 10000) / 100 : undefined;
}

/**
 * A quota pool's usage page (`url`), if it is safe to offer as a link: an absolute `http(s)` URL
 * with a host, returned in its parsed form (`URL.href`). Anything else (`javascript:`, `file:`,
 * relative, unparseable) is `undefined`.
 *
 * The parsed form matters: `https:/logout` parses as a URL on its own, but as an `href` on an
 * `https` page it is relative to that page. So the text must start with `http(s)://`, and what
 * is returned never depends on the page it is used on.
 */
export function quotaPoolUrl(pool: Pick<QuotaPool, "url">): string | undefined {
  if (typeof pool.url !== "string" || !/^https?:\/\//i.test(pool.url)) return undefined;
  try {
    const url = new URL(pool.url);
    return (url.protocol === "https:" || url.protocol === "http:") && url.hostname ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** OpenRouter's pages for the pools `parseOpenRouterQuota` builds. */
const OPENROUTER_CREDITS_URL = "https://openrouter.ai/settings/credits";
const OPENROUTER_KEYS_URL = "https://openrouter.ai/settings/keys";

/** Whether `baseUrl` is OpenRouter's API (the only one with a quota endpoint for an API key). */
export function isOpenRouterUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

const INTERVALS: Record<string, { window: string; label: string }> = {
  daily: { window: "P1D", label: "Daily limit" },
  weekly: { window: "P7D", label: "Weekly limit" },
  monthly: { window: "P1M", label: "Monthly limit" },
};

/** Labels of OpenRouter's budget scopes (`GET /key` → `budgets[].scope`); another scope shows as is. */
const SCOPE_LABELS: Record<string, string> = {
  key_limit: "API key limit",
  api_key: "API key budget",
  member: "Member budget",
  workspace: "Workspace budget",
  workspace_default_member: "Workspace member budget",
  workspace_default_key: "Workspace key budget",
};

function setIf<K extends keyof QuotaMeter>(meter: QuotaMeter, key: K, value: QuotaMeter[K] | undefined): void {
  if (value !== undefined) meter[key] = value;
}

/** One meter of a USD limit (a budget or the key's own limit). */
function usdMeter(
  meterId: string,
  interval: string | undefined,
  values: { used?: number; limit?: number; remaining?: number; resetsAt?: string },
): QuotaMeter {
  const known = interval ? INTERVALS[interval] : undefined;
  const meter: QuotaMeter = { meterId, label: known?.label ?? (interval ? `${interval} limit` : "Limit") };
  const { used, limit, remaining } = values;
  setIf(meter, "usedPercent", used !== undefined && limit !== undefined ? percent(used, limit) : undefined);
  setIf(meter, "used", used !== undefined ? usd(used) : undefined);
  setIf(meter, "limit", limit !== undefined ? usd(limit) : undefined);
  setIf(meter, "remaining", remaining !== undefined ? usd(remaining) : undefined);
  meter.unit = "USD";
  setIf(meter, "window", known?.window);
  setIf(meter, "resetsAt", values.resetsAt);
  // OpenRouter: "zero or negative blocks requests". Closeness to the limit is left to the client.
  if (remaining !== undefined && remaining <= 0) meter.status = "exceeded";
  return meter;
}

function poolState(meters: QuotaMeter[]): QuotaPool["state"] {
  return meters.some((m) => m.status === "exceeded") ? "exhausted" : "available";
}

/** The next 00:00 UTC after `now` (OpenRouter's daily counters are per UTC day). */
function nextUtcMidnight(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

/**
 * Maps OpenRouter's `GET /key` and `GET /credits` responses (either may be missing) to quota
 * pools, in this order:
 *
 * - `credits` ("Credits"): the account's purchased credits (`total_credits` → `limit`), usage
 *   (`total_usage` → `used`) and what is left (`remaining`), in USD; `exhausted` at or below zero.
 * - One pool per budget scope in `budgets` (`key_limit`, `member`, `workspace`, …), in
 *   OpenRouter's enforcement order, with a meter per reset interval (`daily` / `weekly` /
 *   `monthly` / `total`): `spend_usd` → `used`, `limit_usd` → `limit`, `remaining_usd` →
 *   `remaining`, `reset_interval` → `window`, `resets_at` → `resetsAt`. Without a `key_limit`
 *   budget, a key with a `limit` gets that pool from `limit` / `limit_remaining` / `limit_reset`.
 * - `free_models` ("Free model requests"): `free_model_daily_requests` (`used` / `limit` /
 *   `remaining` requests per UTC day, so it resets at the next 00:00 UTC).
 */
export function parseOpenRouterQuota(key: unknown, credits?: unknown, now: number = Date.now()): QuotaPool[] {
  const k = isRecord(key) && isRecord(key.data) ? key.data : isRecord(key) ? key : {};
  const c = isRecord(credits) && isRecord(credits.data) ? credits.data : isRecord(credits) ? credits : {};
  const pools: QuotaPool[] = [];

  const totalCredits = num(c.total_credits);
  const totalUsage = num(c.total_usage);
  if (totalCredits !== undefined || totalUsage !== undefined) {
    const remaining =
      totalCredits !== undefined && totalUsage !== undefined ? totalCredits - totalUsage : undefined;
    const meter: QuotaMeter = { meterId: "balance", label: "Balance" };
    setIf(
      meter,
      "usedPercent",
      totalUsage !== undefined && totalCredits !== undefined ? percent(totalUsage, totalCredits) : undefined,
    );
    setIf(meter, "used", totalUsage !== undefined ? usd(totalUsage) : undefined);
    setIf(meter, "limit", totalCredits !== undefined ? usd(totalCredits) : undefined);
    setIf(meter, "remaining", remaining !== undefined ? usd(remaining) : undefined);
    meter.unit = "USD";
    // A balance at or below zero gets 402s, even for free models.
    if (remaining !== undefined && remaining <= 0) meter.status = "exceeded";
    pools.push({
      poolId: "credits",
      label: "Credits",
      state: poolState([meter]),
      url: OPENROUTER_CREDITS_URL,
      meters: [meter],
    });
  }

  const budgetPools = new Map<string, QuotaPool>();
  for (const b of Array.isArray(k.budgets) ? k.budgets : []) {
    if (!isRecord(b)) continue;
    const scope = str(b.scope) ?? "budget";
    let pool = budgetPools.get(scope);
    if (!pool) {
      pool = { poolId: scope, label: SCOPE_LABELS[scope] ?? scope, url: OPENROUTER_KEYS_URL, meters: [] };
      budgetPools.set(scope, pool);
    }
    const interval = str(b.reset_interval);
    let meterId = interval ?? "total";
    if (pool.meters.some((m) => m.meterId === meterId)) meterId = `${meterId}_${pool.meters.length + 1}`;
    pool.meters.push(
      usdMeter(meterId, interval, {
        used: num(b.spend_usd),
        limit: num(b.limit_usd),
        remaining: num(b.remaining_usd),
        resetsAt: str(b.resets_at),
      }),
    );
  }
  const keyLimit = num(k.limit);
  if (!budgetPools.has("key_limit") && keyLimit !== undefined) {
    const interval = str(k.limit_reset);
    budgetPools.set("key_limit", {
      poolId: "key_limit",
      label: SCOPE_LABELS.key_limit,
      url: OPENROUTER_KEYS_URL,
      meters: [usdMeter(interval ?? "total", interval, { limit: keyLimit, remaining: num(k.limit_remaining) })],
    });
  }
  for (const pool of budgetPools.values()) {
    pool.state = poolState(pool.meters);
    pools.push(pool);
  }

  const free = isRecord(k.free_model_daily_requests) ? k.free_model_daily_requests : undefined;
  if (free) {
    const used = num(free.used);
    const limit = num(free.limit);
    const remaining = num(free.remaining);
    if (used !== undefined || limit !== undefined || remaining !== undefined) {
      const meter: QuotaMeter = { meterId: "daily", label: "Daily requests" };
      setIf(meter, "usedPercent", used !== undefined && limit !== undefined ? percent(used, limit) : undefined);
      setIf(meter, "used", used);
      setIf(meter, "limit", limit);
      setIf(meter, "remaining", remaining);
      meter.unit = "requests";
      meter.window = "P1D";
      meter.resetsAt = nextUtcMidnight(now);
      if (remaining !== undefined && remaining <= 0) meter.status = "exceeded";
      pools.push({
        poolId: "free_models",
        label: "Free model requests",
        description: "Requests to :free models",
        state: poolState([meter]),
        meters: [meter],
      });
    }
  }
  return pools;
}

/**
 * Reads OpenRouter's quota for an API key: `GET ${baseUrl}/key` and `GET ${baseUrl}/credits` in
 * parallel, mapped by `parseOpenRouterQuota`. One of them failing leaves its pools out (OpenRouter
 * documents `/credits` as needing a management key); both failing rejects.
 */
export async function fetchOpenRouterQuota(options: FetchQuotaOptions): Promise<QuotaPool[]> {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${options.apiKey}` };
  for (const name of Object.keys(options.headers ?? {})) delete headers[name.toLowerCase()];
  const get = async (path: string): Promise<unknown> => {
    const res = await doFetch(`${baseUrl}${path}`, {
      method: "GET",
      headers: { ...headers, ...options.headers },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!res.ok) throw new Error(`Quota request failed (${res.status}) for ${baseUrl}${path}`);
    return await res.json();
  };
  const [key, credits] = await Promise.allSettled([get("/key"), get("/credits")]);
  if (key.status === "rejected" && credits.status === "rejected") throw key.reason;
  return parseOpenRouterQuota(
    key.status === "fulfilled" ? key.value : undefined,
    credits.status === "fulfilled" ? credits.value : undefined,
  );
}

/**
 * The `QUOTA_EXCEEDED` data of an OpenRouter error body that names a spent quota, or `undefined`
 * for any other failure. OpenRouter's `error.metadata.limit_source`: `openrouter_key_limit`
 * (the key's limit, pool `key_limit`), `openrouter_guardrail_budget` /
 * `openrouter_workspace_budget` (pool = the budget's `scope`), `openrouter_credits` (the balance,
 * pool `credits`). The in-flight budget (`openrouter_in_flight_budget`) is transient and no quota.
 */
export function openRouterQuotaError(body: unknown): { poolId?: string; resetsAt?: string } | undefined {
  const err = isRecord(body) && isRecord(body.error) ? body.error : undefined;
  const meta = err && isRecord(err.metadata) ? err.metadata : undefined;
  const source = meta ? str(meta.limit_source) : undefined;
  if (!meta || !source) return undefined;
  const resetsAt = str(meta.resets_at);
  let poolId: string | undefined;
  if (source === "openrouter_key_limit") poolId = str(meta.scope) ?? "key_limit";
  else if (source === "openrouter_guardrail_budget" || source === "openrouter_workspace_budget") {
    poolId = str(meta.scope);
  } else if (source === "openrouter_credits") {
    // `weight_exceeds_budget` is one request too large for the in-flight budget, not a spent balance.
    if (meta.reason === "weight_exceeds_budget") return undefined;
    poolId = "credits";
  } else {
    return undefined;
  }
  return { ...(poolId ? { poolId } : {}), ...(resetsAt ? { resetsAt } : {}) };
}
