/**
 * `acp-web` — Browser-first Agent Client Protocol (ACP) client, transports,
 * and in-browser BYOK-as-ACP agent shim.
 *
 * All exports from the root entrypoint are 100% browser-, Web Worker-, Bun-,
 * and Node.js-compatible with zero runtime dependencies.
 *
 * For the Node.js local stdio-to-WebSocket bridge, import `"acp-web/bridge"`.
 */

export * from "./protocol.js";
export * from "./v1-compat.js";
export * from "./client.js";
export * from "./decisions.js";
export * from "./transports.js";
export * from "./byok-agent.js";
export * from "./message-log.js";
export * from "./models.js";
export * from "./quota.js";
export * from "./session-store.js";
export * from "./version.js";
