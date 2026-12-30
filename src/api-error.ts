import { QUOTA_EXCEEDED } from "./protocol.js";
import { openRouterQuotaError } from "./quota.js";

/**
 * The error of a failed model request. A `402` / `403` whose body names a spent quota (OpenRouter's
 * `error.metadata.limit_source`, see `openRouterQuotaError`) is ACP's `QUOTA_EXCEEDED` (-32003)
 * with the pool in `data`; any other failure keeps the code `-32000 - status`.
 */
export async function apiError(label: string, response: Response): Promise<Error> {
  const errBody = await response.text().catch(() => response.statusText);
  const message = `${label} (${response.status}): ${errBody.slice(0, 600)}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(errBody);
  } catch {
    parsed = undefined;
  }
  return statusError(message, response.status, parsed);
}

export function statusError(message: string, status: number, body: unknown): Error {
  const data = status === 402 || status === 403 ? openRouterQuotaError(body) : undefined;
  return Object.assign(new Error(message), data ? { code: QUOTA_EXCEEDED, data } : { code: -32000 - status });
}
