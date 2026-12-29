/**
 * The page of a tool call (MCP Apps, SEP-1865) in a sandboxed frame, and the host's side of the
 * protocol it speaks: JSON-RPC over `postMessage`. The chat loads this module with the first page.
 *
 * The page is not trusted. It runs in two nested `srcdoc` frames without `allow-same-origin`: the
 * outer one has only our code, which sets the CSP and passes messages on, the inner one the page. Both
 * have an opaque origin. The inner one inherits the CSP, and its own navigation is subject to the outer
 * one's `frame-src`: a single frame could load any address, with what it knows in the query.
 */
import { VERSION } from "../version.js";
import { h } from "./dom.js";
import { APP_MIME_TYPE, type AppCall, type AppTool, type McpAppCsp } from "./mcp-apps.js";

const PROTOCOL_VERSION = "2026-01-26";
/** `allow-forms`: without it a form has no `submit` event; the CSP lets none be sent. */
const SANDBOX = "allow-scripts allow-forms";
/** Not 0: browsers stop the animation frames of a frame without a size, and it could not grow again. */
const MIN_HEIGHT = 40;
const MAX_HEIGHT = 800;
const MAX_MESSAGE_CHARS = 20_000;
const START_TIMEOUT_MS = 30_000;
/** After the frame has loaded: until the message of its script is here. */
const PROXY_TIMEOUT_MS = 1000;

export interface McpAppFrameOptions {
  /** The place in the tool's card. */
  element: HTMLElement;
  call: AppCall;
  /** The chat's element, whose colors and fonts the page gets. */
  chat: HTMLElement;
  /** Asks the user whether the page may call the tool. */
  confirm(tool: AppTool, input: unknown, signal: AbortSignal): Promise<boolean>;
  /** Puts what the page wants to say into the input. */
  propose(text: string): void;
}

export interface McpAppFrame {
  dispose(): void;
}

interface AppPage {
  html: string;
  csp: McpAppCsp;
}

interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: Record<string, unknown> | null;
  /** From the frame's own script, with `ui/open-link`. */
  clicked?: unknown;
}

const refusal = (code: number, message: string) => Object.assign(new Error(message), { code });

/** Web addresses only: nothing that could add a keyword or a directive. */
function origins(domains: unknown): string[] {
  return Array.isArray(domains)
    ? domains.filter((d): d is string => typeof d === "string" && /^(https?|wss?):\/\/[^\s;,'"]+$/i.test(d))
    : [];
}

function approved(csp: McpAppCsp | undefined): McpAppCsp {
  return {
    connectDomains: origins(csp?.connectDomains),
    resourceDomains: origins(csp?.resourceDomains),
    frameDomains: origins(csp?.frameDomains),
    baseUriDomains: origins(csp?.baseUriDomains),
  };
}

/**
 * The page's CSP. `data:` and `blob:` are the page's own content. No `'self'`: a `srcdoc` document has
 * no address of its own.
 */
function policy({ connectDomains, resourceDomains, frameDomains, baseUriDomains }: McpAppCsp): string {
  const resources = ["data:", "blob:", ...(resourceDomains ?? [])].join(" ");
  const only = (domains: string[] | undefined) => (domains?.length ? domains.join(" ") : "'none'");
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${resources}`,
    `style-src 'unsafe-inline' ${resources}`,
    `img-src ${resources}`,
    `font-src ${resources}`,
    `media-src ${resources}`,
    `worker-src ${resources}`,
    `connect-src ${["data:", "blob:", ...(connectDomains ?? [])].join(" ")}`,
    `frame-src ${only(frameDomains)}`,
    `base-uri ${only(baseUriDomains)}`,
    "object-src 'none'",
    "form-action 'none'",
  ].join("; ");
}

/**
 * The outer frame's script: the spec's sandbox proxy, which has the page already. It says whether the
 * user clicked in the page: here a click counts from the page, but not from the chat or its site.
 */
const PROXY = `(() => {
  const app = document.querySelector("iframe");
  addEventListener("message", ({ source, data }) => {
    if (source === parent) {
      const theme = data?.method === "ui/notifications/host-context-changed" && data.params?.theme;
      if (theme) document.documentElement.style.colorScheme = theme;
      app.contentWindow.postMessage(data, "*");
    } else if (source === app.contentWindow && !String(data?.method).startsWith("ui/notifications/sandbox-")) {
      const clicked = navigator.userActivation?.isActive === true;
      parent.postMessage(data?.method === "ui/open-link" ? { ...data, clicked } : data, "*");
    }
  });
  parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} }, "*");
})()`;

const attribute = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

/**
 * The outer frame's document with the page in it. The `<base>` stands before the CSP, which forbids
 * one: without it the page would see the address of the page that the chat is in.
 */
export function sandboxDocument({ html, csp }: AppPage, theme: string): string {
  return `<!doctype html><html style="color-scheme:${theme}"><head><meta charset="utf-8">
<base href="https://mcp-app.invalid/"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${attribute(policy(csp))}">
<style>html,body{height:100%;margin:0;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style>
</head><body><iframe sandbox="${SANDBOX}" referrerpolicy="no-referrer" srcdoc="${attribute(html)}"></iframe>
<script>${PROXY}</script></body></html>`;
}

/** Reads the page from the server of its tool. */
async function readPage({ server, uri }: AppCall): Promise<AppPage> {
  const { contents } = (await server.request("resources/read", { uri })) as { contents?: unknown };
  const [content] = (Array.isArray(contents) ? contents : []) as {
    mimeType?: string;
    text?: string;
    blob?: string;
    _meta?: { ui?: { csp?: McpAppCsp } };
  }[];
  if (content?.mimeType?.replace(/\s/g, "").toLowerCase() !== APP_MIME_TYPE)
    throw new Error(`${uri} is not a page (${APP_MIME_TYPE})`);
  const { text, blob } = content;
  const html = text ?? new TextDecoder().decode(Uint8Array.from(atob(blob ?? ""), (char) => char.charCodeAt(0)));
  if (!html) throw new Error(`${uri} is empty`);
  return { html, csp: approved(content._meta?.ui?.csp) };
}

/** The spec's names for the chat's colors and fonts (`styles.ts`). */
const VARIABLES: Record<string, string> = {
  "--color-background-primary": "--_bg",
  "--color-background-secondary": "--_surface",
  "--color-background-tertiary": "--_code-bg",
  "--color-text-primary": "--_text",
  "--color-text-secondary": "--_muted",
  "--color-text-tertiary": "--_muted",
  "--color-text-info": "--_link",
  "--color-text-danger": "--_danger",
  "--color-text-success": "--_ok",
  "--color-text-warning": "--_warn",
  "--color-border-primary": "--_border",
  "--color-border-secondary": "--_border",
  "--color-ring-primary": "--_accent",
  "--font-sans": "--_font",
  "--font-mono": "--_mono",
  "--border-radius-md": "--_radius",
};

/** Shows the page of `call`. One that can't be shown leaves the card as it is without a page. */
export function showMcpApp({ element, call, chat, confirm, propose }: McpAppFrameOptions): McpAppFrame {
  const { server, tool } = call;
  const over = new AbortController();
  const { signal } = over;
  const frame = h("iframe", {
    class: "tool-app",
    part: "tool-app",
    title: `Page of ${tool.title ?? tool.annotations?.title ?? tool.name}`,
    sandbox: SANDBOX,
    referrerpolicy: "no-referrer",
  });
  let page: AppPage | null = null;
  /** The frame's script runs. */
  let proxied = false;
  /** The page said that it is there (`initialized`): nothing goes to it before. */
  let ready = false;
  /** One question at a time. */
  let asking: Promise<unknown> = Promise.resolve();
  /** The host context as the page has it, by key as JSON. */
  let told: Record<string, string> = {};

  const theme = () => (getComputedStyle(chat).colorScheme === "dark" ? "dark" : "light");
  const post = (message: object) => frame.contentWindow?.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const notify = (method: string, params: object) => post({ method, params });

  function dispose(): void {
    if (signal.aborted) return;
    // The frame goes at once: the page can't put it off.
    if (ready) post({ id: "teardown", method: "ui/resource-teardown", params: { reason: "The chat closes it" } });
    over.abort();
    clearTimeout(startTimer);
    resized?.disconnect();
    restyled.disconnect();
    call.onOutcome = undefined;
    frame.remove();
  }
  const fail = (reason: string) => {
    if (signal.aborted) return;
    dispose();
    console.warn(`acp-web: the page of the tool ${tool.name} can't be shown: ${reason}`);
  };

  function hostContext(): Record<string, unknown> {
    const style = getComputedStyle(chat);
    const variables = Object.entries(VARIABLES)
      .map(([name, own]) => [name, style.getPropertyValue(own).trim()])
      .filter(([, value]) => value);
    return {
      // MCP requires the schema, and the official SDK takes no context without it.
      toolInfo: { tool: { inputSchema: { type: "object" }, ...tool } },
      theme: theme(),
      styles: { variables: Object.fromEntries(variables) },
      displayMode: "inline",
      availableDisplayModes: ["inline"],
      containerDimensions: { width: frame.clientWidth, maxHeight: MAX_HEIGHT },
      locale: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      platform: "web",
    };
  }
  /** What of the host context is not as the page has it. */
  function contextChanges(): Record<string, unknown> {
    const changes = Object.entries(hostContext()).filter(([key, value]) => {
      const json = JSON.stringify(value);
      const changed = told[key] !== json;
      told[key] = json;
      return changed;
    });
    return Object.fromEntries(changes);
  }
  let checking = false;
  /** Looks for changes after the page has settled: it may set its styles many times in a row. */
  function checkContext(): void {
    if (checking) return;
    checking = true;
    setTimeout(() => {
      checking = false;
      if (signal.aborted || !ready) return;
      const changes = contextChanges();
      if (Object.keys(changes).length > 0) notify("ui/notifications/host-context-changed", changes);
    }, 50);
  }

  const showOutcome = () => {
    if (ready && call.outcome) notify(call.outcome.method, call.outcome.params);
  };

  async function callTool({ name, arguments: args = {} }: Record<string, unknown>): Promise<unknown> {
    if (!args || typeof args !== "object" || Array.isArray(args))
      throw refusal(-32602, "The arguments of a tool are an object");
    // As JSON: `postMessage` also brings a `Map` and the like, of which the question would show nothing.
    const input: unknown = JSON.parse(JSON.stringify(args));
    const wanted = typeof name === "string" ? await server.appTool(name) : null;
    if (!wanted) throw refusal(-32602, `This page can't call a tool ${String(name)}`);
    if (wanted.annotations?.readOnlyHint !== true) {
      const answer = asking.then(() => !signal.aborted && confirm(wanted, input, signal));
      asking = answer.catch(() => {});
      if (!(await answer))
        return { content: [{ type: "text", text: "The user declined this tool call." }], isError: true };
    }
    if (signal.aborted) throw refusal(-32000, "The page is closed");
    return server.request("tools/call", { name, arguments: input });
  }

  function openLink(url: unknown, clicked: boolean): void {
    const target = typeof url === "string" && URL.canParse(url) ? new URL(url) : null;
    if (target?.protocol !== "https:" && target?.protocol !== "http:")
      throw refusal(-32000, "Only http and https links can be opened");
    // The second: one click opens one link.
    if (!clicked || navigator.userActivation?.isActive === false)
      throw refusal(-32000, "A link opens only when the user clicks something");
    window.open(target.href, "_blank", "noopener,noreferrer");
  }

  function say({ role, content }: Record<string, unknown>): void {
    const text = [content]
      .flat()
      .map((block) => (block as { type?: string; text?: unknown } | null) ?? {})
      .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
      .join("\n\n")
      .trim();
    if (role !== "user" || !text) throw refusal(-32602, "Only text in the user's role can be proposed");
    propose(text.slice(0, MAX_MESSAGE_CHARS));
  }

  async function answer(method: string, params: Record<string, unknown>, clicked: boolean): Promise<unknown> {
    switch (method) {
      case "ui/initialize":
        told = {};
        return {
          protocolVersion: PROTOCOL_VERSION,
          hostInfo: { name: "acp-web", version: VERSION },
          hostCapabilities: { openLinks: {}, serverTools: {}, message: { text: {} }, sandbox: { csp: page?.csp } },
          hostContext: contextChanges(),
        };
      case "ping":
        return {};
      case "tools/call":
        return callTool(params);
      case "ui/open-link":
        openLink(params.url, clicked);
        return {};
      case "ui/message":
        say(params);
        return {};
      case "ui/request-display-mode":
        return { mode: "inline" };
      default:
        throw refusal(-32601, `Method not found: ${method}`);
    }
  }

  function heard(method: string, params: Record<string, unknown>): void {
    if (method === "ui/notifications/sandbox-proxy-ready") {
      proxied = true;
      ready = false;
    } else if (method === "ui/notifications/initialized") {
      // Again when the page has loaded itself anew.
      ready = true;
      clearTimeout(startTimer);
      notify("ui/notifications/tool-input", { arguments: call.input });
      showOutcome();
      checkContext();
    } else if (method === "ui/notifications/size-changed" && Number.isFinite(params.height)) {
      frame.style.height = `${Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(params.height as number)))}px`;
    }
  }

  window.addEventListener(
    "message",
    ({ source, data }: MessageEvent<RpcMessage | null>) => {
      if (!source || source !== frame.contentWindow || data?.jsonrpc !== "2.0" || typeof data.method !== "string")
        return;
      const { id, method } = data;
      const params = data.params && typeof data.params === "object" ? data.params : {};
      if (typeof id !== "string" && typeof id !== "number") return heard(method, params);
      answer(method, params, data.clicked === true).then(
        (result) => post({ id, result }),
        (err: unknown) => {
          const { code, message } = err as { code?: unknown; message?: string };
          post({ id, error: { code: typeof code === "number" ? code : -32603, message: message ?? String(err) } });
        },
      );
    },
    { signal },
  );
  // The embedding page's CSP counts in a `srcdoc` frame too. When it forbids inline scripts, no page
  // can run there, and the frame's own script does not report.
  frame.addEventListener("load", () => {
    setTimeout(() => {
      if (!proxied) fail("the Content-Security-Policy of this site doesn't allow inline scripts");
    }, PROXY_TIMEOUT_MS);
  });
  const startTimer = setTimeout(() => fail("it did not start"), START_TIMEOUT_MS);
  const resized = typeof ResizeObserver === "function" ? new ResizeObserver(checkContext) : null;
  resized?.observe(frame);
  // The chat's colors follow its element's attributes, the page around it and the system.
  const restyled = new MutationObserver(checkContext);
  for (const el of [chat, document.documentElement, document.body])
    restyled.observe(el, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", checkContext, { signal });
  call.onOutcome = showOutcome;

  readPage(call)
    .then((read) => {
      if (signal.aborted) return;
      page = read;
      frame.srcdoc = sandboxDocument(read, theme());
      element.append(frame);
    })
    .catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
  return { dispose };
}
