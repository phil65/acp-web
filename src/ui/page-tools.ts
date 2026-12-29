import type { ContentBlock, EmbeddedResourceContents, McpHandlerLike, Meta } from "../protocol.js";
import { APP_MIME_TYPE, type McpAppCsp, type McpToolAnnotations } from "./mcp-apps.js";

/** An MCP `CallToolResult`. The agent reads `content`; the tool's page (`ui`) gets all of it. */
interface CallResult {
  content: ContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  _meta?: Meta;
}

/** What a page tool's handler may return. */
export type PageToolResult =
  string | ContentBlock[] | CallResult | Record<string, unknown> | number | boolean | null | undefined | void;

/** The page of a page tool, and who may call the tool (MCP Apps, `_meta.ui`). */
export interface PageToolUi {
  /**
   * The HTML document that the chat shows in the tool's card, in a sandboxed frame. It talks to the
   * chat as an MCP App, e.g. with the `App` class of `@modelcontextprotocol/ext-apps`.
   */
  html?: string | (() => string | Promise<string>);
  /** Where the page may load from and connect to. Default: nowhere, all has to be in `html`. */
  csp?: McpAppCsp;
  /** Default both. `["app"]`: only the server's pages may call the tool, the agent doesn't see it. */
  visibility?: ("model" | "app")[];
}

/** A page function the agent may call. */
export interface PageTool {
  name: string;
  description?: string;
  /** JSON Schema of the arguments (default: no arguments). */
  inputSchema?: Record<string, unknown>;
  /**
   * Runs the tool. A string is the answer as text, a plain object or number is sent as JSON,
   * `ContentBlock[]` (text, images) or `{ content, isError }` as they are. A thrown error is
   * reported to the agent as a failed call. With `ui`, a plain object is also the result's
   * `structuredContent`, which pages read.
   */
  handler(args: Record<string, unknown>): PageToolResult | Promise<PageToolResult>;
  /** MCP hints about the tool, e.g. `{ readOnlyHint: true }`: a page may call it without asking. */
  annotations?: McpToolAnnotations;
  /** Shows a page with the tool's result (MCP Apps): its HTML, or more settings. */
  ui?: string | PageToolUi;
}

type McpResponse = Awaited<ReturnType<McpHandlerLike["handleRequest"]>>;

function isContentBlocks(value: unknown): value is ContentBlock[] {
  return (
    Array.isArray(value) &&
    value.every((b) => b && typeof b === "object" && typeof (b as { type?: unknown }).type === "string")
  );
}

function toCallResult(value: PageToolResult, structured: boolean): CallResult {
  if (typeof value === "string") return { content: [{ type: "text", text: value }] };
  if (isContentBlocks(value)) return { content: value };
  if (value && typeof value === "object" && isContentBlocks((value as { content?: unknown }).content)) {
    return value as CallResult;
  }
  if (value === undefined) return { content: [{ type: "text", text: "Done." }] };
  const plain = structured && value !== null && typeof value === "object" && !Array.isArray(value);
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    ...(plain ? { structuredContent: value as Record<string, unknown> } : {}),
  };
}

/** An argument of a page prompt (MCP `PromptArgument`). */
export interface PagePromptArgument {
  name: string;
  description?: string;
  /** The prompt can't run without it. Default `false` (as in MCP). */
  required?: boolean;
}

/**
 * A prompt template of the page (an MCP prompt): offered in the chat's `/` menu, filled in
 * client-side and sent as the user's message; agents that read MCP prompts get it from the page's
 * MCP server too (`prompts/list`, `prompts/get`).
 */
export interface PagePrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: PagePromptArgument[];
  /**
   * The message: a string with `{arg}` placeholders (replaced by the arguments' values, a missing
   * optional one by nothing), or a function of the arguments giving text or ACP content blocks.
   */
  template: string | ((args: Record<string, string>) => string | ContentBlock[] | Promise<string | ContentBlock[]>);
}

/**
 * A resource of the page (an MCP resource): attached to a message with the chat's `@` picker,
 * and listed and read by agents through the page's MCP server (`resources/list`, `resources/read`).
 */
export interface PageResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  /** Default: `text/plain` for text, `application/octet-stream` for bytes. */
  mimeType?: string;
  /** The current content: text, or bytes (sent base64-encoded as a `blob`). */
  read(): string | Uint8Array | Promise<string | Uint8Array>;
}

/** Replaces `{name}` placeholders with `args[name]`; declared arguments without a value become `""`. */
export function fillPromptTemplate(
  template: string,
  args: Record<string, string>,
  declared: readonly PagePromptArgument[] = [],
): string {
  const names = new Set(declared.map((a) => a.name));
  return template.replace(/\{([A-Za-z_][\w-]*)\}/g, (match, name: string) =>
    Object.hasOwn(args, name) ? String(args[name]) : names.has(name) ? "" : match,
  );
}

/** The required arguments of `prompt` that `args` leaves empty. */
export function missingPromptArguments(prompt: PagePrompt, args: Record<string, string>): string[] {
  return (prompt.arguments ?? []).filter((a) => a.required && !args[a.name]?.trim()).map((a) => a.name);
}

/** Fills in a page prompt: its message as ACP content blocks. */
export async function renderPagePrompt(prompt: PagePrompt, args: Record<string, string>): Promise<ContentBlock[]> {
  const out =
    typeof prompt.template === "function"
      ? await prompt.template(args)
      : fillPromptTemplate(prompt.template, args, prompt.arguments);
  if (typeof out === "string") return [{ type: "text", text: out }];
  if (!isContentBlocks(out)) throw new Error(`Prompt ${prompt.name} returned neither text nor content blocks`);
  return out;
}

function base64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Reads a page resource as MCP / ACP resource contents (`text`, or `blob` in base64). */
export async function readPageResource(resource: PageResource): Promise<EmbeddedResourceContents> {
  const value = await resource.read();
  if (typeof value === "string") return { uri: resource.uri, mimeType: resource.mimeType ?? "text/plain", text: value };
  if (value instanceof Uint8Array) {
    return { uri: resource.uri, mimeType: resource.mimeType ?? "application/octet-stream", blob: base64(value) };
  }
  throw new Error(`Resource ${resource.uri} returned neither text nor bytes`);
}

/** MCP prompt message content: ACP content blocks are MCP's, but MCP has no `skill` block. */
const MCP_CONTENT = new Set(["text", "image", "audio", "resource", "resource_link"]);

/**
 * A small in-browser MCP server over mutable lists of page tools, prompts and resources:
 * `tools/list`, `tools/call`, `prompts/list`, `prompts/get`, `resources/list`, `resources/read`
 * (plus `initialize`, `server/discover` and `ping`), for the BYOK agent and, over ACP (`mcp/message`), any agent.
 */
export function createPageToolServer(name = "page"): McpHandlerLike & {
  tools: Map<string, PageTool>;
  prompts: Map<string, PagePrompt>;
  resources: Map<string, PageResource>;
} {
  const tools = new Map<string, PageTool>();
  const prompts = new Map<string, PagePrompt>();
  const resources = new Map<string, PageResource>();
  const reply = (id: string | number | null | undefined, result: unknown): McpResponse => ({
    jsonrpc: "2.0",
    id: id ?? null,
    result,
  });
  const uiOf = ({ ui }: PageTool): PageToolUi | undefined => (typeof ui === "string" ? { html: ui } : ui);
  const pageUri = (tool: PageTool) => `ui://${encodeURIComponent(name)}/${encodeURIComponent(tool.name)}`;
  const pageOf = (uri: string) => {
    const tool = [...tools.values()].find((t) => pageUri(t) === uri);
    return tool && uiOf(tool);
  };
  const toolMeta = (tool: PageTool) => {
    const ui = uiOf(tool);
    if (!ui) return {};
    const { html, visibility } = ui;
    return {
      _meta: { ui: { ...(html ? { resourceUri: pageUri(tool) } : {}), ...(visibility ? { visibility } : {}) } },
    };
  };
  const fail = (id: string | number, code: number, message: string): McpResponse => ({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });
  return {
    tools,
    prompts,
    resources,
    async handleRequest(req) {
      if (req.id === undefined || req.id === null) return null; // a notification
      switch (req.method) {
        case "initialize":
          return reply(req.id, {
            protocolVersion: (req.params?.protocolVersion as string | undefined) ?? "2025-06-18",
            capabilities: { tools: {}, prompts: {}, resources: {} },
            serverInfo: { name, version: "1.0.0" },
          });
        case "server/discover":
          // MCP 2026-07-28 has no `initialize`: clients ask this first, and some drop a server whose
          // answer lacks `resultType`, `ttlMs` or `cacheScope`. The lists can change at any time.
          return reply(req.id, {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {}, prompts: {}, resources: {} },
            _meta: { "io.modelcontextprotocol/serverInfo": { name, version: "1.0.0" } },
          });
        case "ping":
          return reply(req.id, {});
        case "tools/list":
          return reply(req.id, {
            tools: [...tools.values()].map((t) => ({
              name: t.name,
              ...(t.description ? { description: t.description } : {}),
              inputSchema: t.inputSchema ?? { type: "object", properties: {} },
              ...(t.annotations ? { annotations: t.annotations } : {}),
              ...toolMeta(t),
            })),
          });
        case "tools/call": {
          const toolName = String(req.params?.name ?? "");
          const tool = tools.get(toolName);
          if (!tool) return fail(req.id, -32602, `Unknown tool: ${toolName}`);
          const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
          try {
            return reply(req.id, toCallResult(await tool.handler(args), Boolean(tool.ui)));
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return reply(req.id, { content: [{ type: "text", text: message }], isError: true });
          }
        }
        case "prompts/list":
          return reply(req.id, {
            prompts: [...prompts.values()].map((p) => ({
              name: p.name,
              ...(p.title ? { title: p.title } : {}),
              ...(p.description ? { description: p.description } : {}),
              ...(p.arguments?.length
                ? {
                    arguments: p.arguments.map((a) => ({
                      name: a.name,
                      ...(a.description ? { description: a.description } : {}),
                      ...(a.required ? { required: true } : {}),
                    })),
                  }
                : {}),
            })),
          });
        case "prompts/get": {
          const promptName = String(req.params?.name ?? "");
          const prompt = prompts.get(promptName);
          if (!prompt) return fail(req.id, -32602, `Unknown prompt: ${promptName}`);
          const raw = (req.params?.arguments ?? {}) as Record<string, unknown>;
          const args = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(v ?? "")]));
          const missing = missingPromptArguments(prompt, args);
          if (missing.length) return fail(req.id, -32602, `Missing required argument: ${missing.join(", ")}`);
          try {
            const blocks = await renderPagePrompt(prompt, args);
            return reply(req.id, {
              ...(prompt.description ? { description: prompt.description } : {}),
              messages: blocks.filter((b) => MCP_CONTENT.has(b.type)).map((content) => ({ role: "user", content })),
            });
          } catch (err) {
            return fail(req.id, -32603, err instanceof Error ? err.message : String(err));
          }
        }
        case "resources/list":
          return reply(req.id, {
            resources: [...resources.values()].map((r) => ({
              uri: r.uri,
              name: r.name,
              ...(r.title ? { title: r.title } : {}),
              ...(r.description ? { description: r.description } : {}),
              ...(r.mimeType ? { mimeType: r.mimeType } : {}),
            })),
          });
        case "resources/templates/list":
          return reply(req.id, { resourceTemplates: [] });
        case "resources/read": {
          const uri = String(req.params?.uri ?? "");
          const resource = resources.get(uri);
          // The page of a tool; `resources/list` leaves these out, as MCP Apps allows.
          const ui = resource ? undefined : pageOf(uri);
          // MCP's "resource not found" error code.
          if (!resource && !ui?.html) return fail(req.id, -32002, `Resource not found: ${uri}`);
          try {
            if (resource) return reply(req.id, { contents: [await readPageResource(resource)] });
            const text = typeof ui!.html === "function" ? await ui!.html() : ui!.html;
            const _meta = ui!.csp ? { _meta: { ui: { csp: ui!.csp } } } : {};
            return reply(req.id, { contents: [{ uri, mimeType: APP_MIME_TYPE, text, ..._meta }] });
          } catch (err) {
            return fail(req.id, -32603, err instanceof Error ? err.message : String(err));
          }
        }
        default:
          return fail(req.id, -32601, `Method not found: ${req.method}`);
      }
    },
  };
}
