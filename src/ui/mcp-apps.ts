/**
 * MCP Apps (SEP-1865), the part between the agent and the MCP servers in the page: which tool calls
 * have a page, and what the agent sees of them. `mcp-app-frame.ts` shows the page; the chat loads it
 * with the first one.
 */
import type { McpHandlerLike, McpRequestContext } from "../protocol.js";

export const APP_MIME_TYPE = "text/html;profile=mcp-app";
const EXTENSION = "io.modelcontextprotocol/ui";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
/** What MCP 2026-07-28 wants to know of the client with each request. */
const CLIENT_META = new Set([
  CLIENT_CAPABILITIES,
  "io.modelcontextprotocol/clientInfo",
  "io.modelcontextprotocol/protocolVersion",
]);

/** Origins that a page may use, e.g. `https://cdn.example.com` (MCP Apps, `_meta.ui.csp`). */
export interface McpAppCsp {
  /** For `fetch`, `XMLHttpRequest` and `WebSocket`. */
  connectDomains?: string[];
  /** For scripts, styles, images, fonts and media. */
  resourceDomains?: string[];
  /** For frames in the page. */
  frameDomains?: string[];
  /** For its `<base>`. */
  baseUriDomains?: string[];
}

/** MCP's hints about a tool. */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** An MCP tool, as `tools/list` gives it. */
export interface AppTool {
  name: string;
  title?: string;
  annotations?: McpToolAnnotations;
  _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
}

/** A tool call of the agent whose tool has a page. */
export interface AppCall {
  server: AppServer;
  tool: AppTool;
  /** The page (`ui://…`). */
  uri: string;
  input: Record<string, unknown>;
  /** What tells the page how it went, once it did. */
  outcome?: { method: string; params: Record<string, unknown> };
  onOutcome?: () => void;
}

type McpRequest = Parameters<McpHandlerLike["handleRequest"]>[0];
type McpResponse = Awaited<ReturnType<McpHandlerLike["handleRequest"]>>;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

/** Whether the agent (`model`) or the server's pages (`app`) may call the tool. */
function visibleTo(tool: AppTool, who: "model" | "app"): boolean {
  const visibility = tool._meta?.ui?.visibility;
  return !Array.isArray(visibility) || visibility.includes(who);
}

/** Tells the server that its client shows pages: the chat does that for the agent. */
function announced(req: McpRequest): McpRequest {
  const withApps = (capabilities: unknown) => ({
    ...record(capabilities),
    extensions: { ...record(record(capabilities).extensions), [EXTENSION]: { mimeTypes: [APP_MIME_TYPE] } },
  });
  const { params } = req;
  if (req.method === "initialize")
    return { ...req, params: { ...params, capabilities: withApps(params?.capabilities) } };
  // MCP 2026-07-28 has no `initialize`: each request names the client's capabilities.
  const meta = record(params?._meta);
  if (!meta[CLIENT_CAPABILITIES]) return req;
  return {
    ...req,
    params: { ...params, _meta: { ...meta, [CLIENT_CAPABILITIES]: withApps(meta[CLIENT_CAPABILITIES]) } },
  };
}

/** Says how a call went; what comes first counts. */
export function settleApp(call: AppCall, outcome: { result: unknown } | { cancelled: string }): void {
  if (call.outcome) return;
  call.outcome =
    "result" in outcome
      ? { method: "ui/notifications/tool-result", params: record(outcome.result) }
      : { method: "ui/notifications/tool-cancelled", params: { reason: outcome.cancelled } };
  call.onOutcome?.();
}

/**
 * An MCP server in the page as the agent gets it. The tools that only pages may call are not there for
 * the agent, and `onCall` hears of its calls to tools with a page.
 */
export class AppServer implements McpHandlerLike {
  readonly #handler: McpHandlerLike;
  readonly #onCall: (call: AppCall, sessionId: string, toolCallId: string) => AppCall;
  readonly #tools = new Map<string, AppTool>();
  /** What the agent's requests say about the client, for the requests from here. */
  #meta: Record<string, unknown> | null = null;
  #nextId = 1;

  /**
   * `onCall` runs before the call and returns the one to report to (an agent may need several requests
   * for one tool call). If it throws, the call doesn't run and the agent gets that error.
   */
  constructor(handler: McpHandlerLike, onCall: (call: AppCall, sessionId: string, toolCallId: string) => AppCall) {
    this.#handler = handler;
    this.#onCall = onCall;
  }

  async handleRequest(req: McpRequest, context: McpRequestContext = {}): Promise<McpResponse> {
    const request = announced(req);
    const meta = Object.entries(record(request.params?._meta)).filter(([key]) => CLIENT_META.has(key));
    if (meta.length > 0) this.#meta = Object.fromEntries(meta);
    if (req.method === "tools/list") {
      const response = await this.#handler.handleRequest(request, context);
      const { tools } = record(response?.result);
      if (!response || !Array.isArray(tools)) return response;
      this.#learn(tools);
      const visible = tools.filter((tool) => visibleTo(record(tool) as unknown as AppTool, "model"));
      return visible.length === tools.length
        ? response
        : { ...response, result: { ...record(response.result), tools: visible } };
    }
    if (req.method !== "tools/call") return this.#handler.handleRequest(request, context);

    const name = String(req.params?.name ?? "");
    // As it is now: a page may change its tools at any time.
    const tool = (await this.#list().catch(() => this.#tools)).get(name);
    if (tool && !visibleTo(tool, "model"))
      return { jsonrpc: "2.0", id: req.id ?? null, error: { code: -32602, message: `Unknown tool: ${name}` } };
    const uri = tool?._meta?.ui?.resourceUri;
    const { sessionId, toolCallId } = context;
    if (!tool || typeof uri !== "string" || !uri.startsWith("ui://") || !sessionId || !toolCallId)
      return this.#handler.handleRequest(request, context);
    const input = record(req.params?.arguments);
    const call = this.#onCall({ server: this, tool, uri, input }, sessionId, toolCallId);
    try {
      const response = await this.#handler.handleRequest(request, context);
      if (!response || response.error) settleApp(call, { cancelled: response?.error?.message ?? "No answer" });
      // The agent asks its user for something and calls again.
      else if (record(response.result).resultType !== "input_required") settleApp(call, { result: response.result });
      return response;
    } catch (err) {
      settleApp(call, { cancelled: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  #learn(tools: unknown[]): void {
    for (const tool of tools as (AppTool | null)[]) if (tool?.name) this.#tools.set(tool.name, tool);
  }

  async #list(): Promise<Map<string, AppTool>> {
    const found: unknown[] = [];
    let cursor: unknown;
    do {
      const { tools, nextCursor } = record(await this.request("tools/list", cursor ? { cursor } : {}));
      if (Array.isArray(tools)) found.push(...tools);
      cursor = nextCursor === cursor ? undefined : nextCursor;
    } while (cursor);
    this.#tools.clear();
    this.#learn(found);
    return this.#tools;
  }

  /** The tool as it is now, if the server's pages may call it. */
  async appTool(name: string): Promise<AppTool | null> {
    const tool = (await this.#list()).get(name);
    return tool && visibleTo(tool, "app") ? tool : null;
  }

  /** A request of the chat or of a page; an MCP error rejects with its `code`. */
  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const response = await this.#handler.handleRequest({
      jsonrpc: "2.0",
      id: `acp-web-app-${this.#nextId++}`,
      method,
      params: this.#meta ? { ...params, _meta: this.#meta } : params,
    });
    if (!response) throw new Error(`The MCP server did not answer ${method}`);
    if (response.error) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.result;
  }
}
