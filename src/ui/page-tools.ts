import type { ContentBlock, McpHandlerLike } from "../protocol.js";

/** What a page tool's handler may return. */
export type PageToolResult =
  | string
  | ContentBlock[]
  | { content: ContentBlock[]; isError?: boolean }
  | Record<string, unknown>
  | number
  | boolean
  | null
  | undefined
  | void;

/** A page function the agent may call. */
export interface PageTool {
  name: string;
  description?: string;
  /** JSON Schema of the arguments (default: no arguments). */
  inputSchema?: Record<string, unknown>;
  /**
   * Runs the tool. A string is the answer as text, a plain object or number is sent as JSON,
   * `ContentBlock[]` (text, images) or `{ content, isError }` as they are. A thrown error is
   * reported to the agent as a failed call.
   */
  handler(args: Record<string, unknown>): PageToolResult | Promise<PageToolResult>;
}

type McpResponse = Awaited<ReturnType<McpHandlerLike["handleRequest"]>>;

function isContentBlocks(value: unknown): value is ContentBlock[] {
  return (
    Array.isArray(value) &&
    value.every((b) => b && typeof b === "object" && typeof (b as { type?: unknown }).type === "string")
  );
}

function toCallResult(value: PageToolResult): { content: ContentBlock[]; isError?: boolean } {
  if (typeof value === "string") return { content: [{ type: "text", text: value }] };
  if (isContentBlocks(value)) return { content: value };
  if (value && typeof value === "object" && isContentBlocks((value as { content?: unknown }).content)) {
    return value as { content: ContentBlock[]; isError?: boolean };
  }
  if (value === undefined) return { content: [{ type: "text", text: "Done." }] };
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/**
 * A small in-browser MCP server over a mutable list of page tools: `tools/list` and `tools/call`
 * (plus `initialize` and `ping`), for the BYOK agent and, over ACP (`mcp/message`), any agent.
 */
export function createPageToolServer(name = "page"): McpHandlerLike & {
  tools: Map<string, PageTool>;
} {
  const tools = new Map<string, PageTool>();
  const reply = (id: string | number | null | undefined, result: unknown): McpResponse => ({
    jsonrpc: "2.0",
    id: id ?? null,
    result,
  });
  return {
    tools,
    async handleRequest(req) {
      if (req.id === undefined || req.id === null) return null; // a notification
      switch (req.method) {
        case "initialize":
          return reply(req.id, {
            protocolVersion: (req.params?.protocolVersion as string | undefined) ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name, version: "1.0.0" },
          });
        case "ping":
          return reply(req.id, {});
        case "tools/list":
          return reply(req.id, {
            tools: [...tools.values()].map((t) => ({
              name: t.name,
              ...(t.description ? { description: t.description } : {}),
              inputSchema: t.inputSchema ?? { type: "object", properties: {} },
            })),
          });
        case "tools/call": {
          const toolName = String(req.params?.name ?? "");
          const tool = tools.get(toolName);
          if (!tool) {
            return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: `Unknown tool: ${toolName}` } };
          }
          const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
          try {
            return reply(req.id, toCallResult(await tool.handler(args)));
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return reply(req.id, { content: [{ type: "text", text: message }], isError: true });
          }
        }
        default:
          return { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } };
      }
    },
  };
}
