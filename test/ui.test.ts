import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { FetchLike, JsonRpcMessage } from "../src/index.js";

// happy-dom replaces fetch, Response, WebSocket, …: keep Bun's for the mocked network.
const NativeResponse = Response;
const NativeReadableStream = ReadableStream;
GlobalRegistrator.register({ url: "https://demo.example/" });
afterAll(() => GlobalRegistrator.unregister());

// Counts imports of @pierre/highlights/core. The mock builds the real module from the two files
// core.js re-exports, only when something imports it.
const highlightsCoreUrl = import.meta.resolve("@pierre/highlights/core");
let highlightsImports = 0;
mock.module(fileURLToPath(highlightsCoreUrl), () => {
  highlightsImports++;
  return {
    ...require(fileURLToPath(new URL("./highlighter.js", highlightsCoreUrl))),
    ...require(fileURLToPath(new URL("./live.js", highlightsCoreUrl))),
  };
});

const { createMemoryTransportPair } = await import("../src/index.js");
const ui = await import("../src/ui/index.js");
const md = await import("../src/ui/markdown.js");
const { mountAcpChat, defineAcpChatElement, createMarkdownView, safeMarkdownUrl, loadSettings, saveSettings, defaultSettings, renderDiffView } = ui;

function sse(chunks: (object | "[DONE]")[]): Response {
  const encoder = new TextEncoder();
  const stream = new NativeReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(`data: ${c === "[DONE]" ? c : JSON.stringify(c)}\n\n`));
      controller.close();
    },
  });
  return new NativeResponse(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A BYOK `fetch` answering chat completions with the given turns, in order. */
function byokFetch(turns: (object | "[DONE]")[][], seen: Record<string, unknown>[] = []): FetchLike {
  return async (url, init) => {
    if (String(url).endsWith("/models")) return new NativeResponse(JSON.stringify({ data: [] }), { status: 200 });
    if (!String(url).endsWith("/chat/completions")) return new NativeResponse("{}", { status: 404 });
    seen.push(JSON.parse(String(init?.body ?? "{}")));
    return sse(turns[seen.length - 1] ?? [{ choices: [{ delta: { content: "?" }, finish_reason: "stop" }] }, "[DONE]"]);
  };
}

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}

const until = async (cond: () => unknown, ms = 3000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

function host(): HTMLElement {
  const el = document.createElement("div");
  document.body.append(el);
  return el;
}

/** Every element in a subtree, for safety checks. */
function allElements(root: ParentNode): Element[] {
  return Array.from(root.querySelectorAll("*"));
}

function assertInert(root: ParentNode): void {
  for (const el of allElements(root)) {
    expect(["SCRIPT", "IFRAME", "OBJECT", "EMBED", "STYLE"]).not.toContain(el.tagName);
    for (const attr of Array.from(el.attributes)) {
      expect(attr.name.startsWith("on")).toBe(false);
      if (attr.name === "href" || attr.name === "src") {
        expect(attr.value.replace(/\s/g, "").toLowerCase()).not.toMatch(/^(javascript|data|vbscript):/);
      }
    }
  }
}

async function renderMd(text: string, streaming = false): Promise<HTMLElement> {
  const el = document.createElement("div");
  const view = createMarkdownView(el);
  await md.markdownReady();
  view.update(text, streaming);
  view.flush?.();
  return el;
}

beforeAll(async () => {
  expect(await md.markdownReady()).toBe(true);
});

describe("markdown rendering", () => {
  test("renders CommonMark + GFM: headings, lists, tables, code, links", async () => {
    const el = await renderMd(
      "# Title\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```\n\n[docs](https://example.com)",
    );
    expect(el.querySelector("h1")?.textContent).toBe("Title");
    expect(el.querySelectorAll("li").length).toBe(2);
    expect(el.querySelector("table td")?.textContent).toBe("1");
    expect(el.querySelector("pre code")?.textContent).toContain("const x = 1;");
    const link = el.querySelector("a[href]")!;
    expect(link.getAttribute("href")).toBe("https://example.com");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
  });

  test("raw HTML never becomes elements: <script>, <img onerror>, inline handlers", async () => {
    const el = await renderMd(
      '<script>alert(1)</script>\n\nHi <img src=x onerror="alert(1)"> <b onclick="alert(2)">bold</b>\n\n<div><iframe src="https://evil"></iframe></div>\n\n<style>*{}</style>',
    );
    assertInert(el);
    expect(el.querySelector("img")).toBeNull();
    expect(el.innerHTML).not.toContain("onerror");
  });

  test("javascript:, data: and protocol-relative links lose their href", async () => {
    const el = await renderMd(
      "[a](javascript:alert(1)) [b](JaVaScRiPt:alert(1)) [c](data:text/html,<script>x</script>) [d](//evil.example) <javascript:alert(1)> [e](java\tscript:x) [ok](mailto:a@b.c) [rel](./page#x)",
    );
    assertInert(el);
    const hrefs = Array.from(el.querySelectorAll("a[href]")).map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["mailto:a@b.c", "./page#x"]);
  });

  test("link titles and attributes are escaped, not injected", async () => {
    const el = await renderMd(
      `[t](https://a.example "x\\" onclick=\\"alert(1)") [u](https://b.example 'y" onmouseover="alert(1)') [v](<https://c.example" onclick="x>)`,
    );
    assertInert(el);
    const a = el.querySelector("a")!;
    expect(a.getAttribute("title")).toBe('x" onclick="alert(1)');
    expect(Array.from(a.attributes).map((x) => x.name).sort()).toEqual(["data-markdown", "href", "rel", "target", "title"]);
  });

  test("images in the Markdown are not loaded unless allowed", async () => {
    const el = await renderMd("![x](https://tracker.example/p.png?d=secret) ![y](data:image/png;base64,AAAA)");
    expect(el.querySelector("img")).toBeNull();
    const allowed = document.createElement("div");
    const view = createMarkdownView(allowed, { allowRemoteImages: true });
    view.update("![x](https://cdn.example/p.png) ![y](data:image/png;base64,AAAA)", false);
    expect(Array.from(allowed.querySelectorAll("img")).map((i) => i.getAttribute("src"))).toEqual(["https://cdn.example/p.png"]);
  });

  test("HTML split across stream chunks stays inert at every step", async () => {
    const el = document.createElement("div");
    const view = createMarkdownView(el);
    const chunks = ["Hello <im", "g src=x on", "error=alert(1)> and <scr", "ipt>alert(2)</sc", "ript> [x](javas", "cript:alert(3)) **do", "ne**"];
    let text = "";
    for (const chunk of chunks) {
      text += chunk;
      view.update(text, true);
      view.flush?.();
      assertInert(el);
    }
    view.update(text, false);
    assertInert(el);
    expect(el.querySelector("strong")?.textContent).toBe("done");
  });

  test("streaming completes unfinished syntax, the final render does not", async () => {
    const el = document.createElement("div");
    const view = createMarkdownView(el);
    view.update("Some **bol", true);
    view.flush?.();
    expect(el.querySelector("strong")?.textContent).toBe("bol");
    view.update("Some **bol", false);
    expect(el.querySelector("strong")).toBeNull();
  });

  test("safeMarkdownUrl", () => {
    expect(safeMarkdownUrl("https://x.y/a", "href")).toBe("https://x.y/a");
    expect(safeMarkdownUrl("#top", "href")).toBe("#top");
    expect(safeMarkdownUrl(" javascript:x", "href")).toBeNull();
    expect(safeMarkdownUrl("vbscript:x", "href")).toBeNull();
    expect(safeMarkdownUrl("file:///etc/passwd", "href")).toBeNull();
    expect(safeMarkdownUrl("\\\\evil\\x", "href")).toBeNull();
    expect(safeMarkdownUrl("https://x.y/a.png", "src")).toBeNull();
    expect(safeMarkdownUrl("https://x.y/a.png", "src", true)).toBe("https://x.y/a.png");
    expect(safeMarkdownUrl("data:image/png;base64,AA", "src", true)).toBeNull();
  });

  test("without WebAssembly SIMD it falls back to plain text", async () => {
    md.resetMarkdownForTests(false);
    try {
      expect(ui.canUseWasm()).toBe(false);
      expect(await md.markdownReady()).toBe(false);
      const el = document.createElement("div");
      const view = createMarkdownView(el);
      view.update("# Not a heading <b>nor bold</b>", false);
      await md.markdownReady();
      expect(el.querySelector("h1, b")).toBeNull();
      expect(el.textContent).toBe("# Not a heading <b>nor bold</b>");
    } finally {
      md.resetMarkdownForTests();
      await md.markdownReady();
    }
  });
});

describe("settings storage", () => {
  test("loads saved string fields over the defaults and ignores the rest", () => {
    const store = memoryStorage({ k: JSON.stringify({ apiKey: "sk-1", mode: "bridge", evil: "x", model: 5 }) });
    const s = loadSettings(store, "k", defaultSettings());
    expect(s.apiKey).toBe("sk-1");
    expect(s.mode).toBe("bridge");
    expect(s.model).toBe("anthropic/claude-sonnet-4");
    expect("evil" in s).toBe(false);
    expect(loadSettings(memoryStorage({ k: "not json" }), "k", defaultSettings()).apiKey).toBe("");
  });

  test("the settings form saves under the configured key", async () => {
    const storage = memoryStorage();
    const el = host();
    const chat = mountAcpChat(el, { storage, storageKey: "my-app:chat", fetch: byokFetch([]) });
    const root = chat.shadowRoot;
    // No key yet: the settings are open.
    const form = root.querySelector("form.settings") as HTMLFormElement;
    expect(form.hidden).toBe(false);
    (root.querySelector('input[type="password"]') as HTMLInputElement).value = "sk-or-test";
    form.requestSubmit();
    const saved = JSON.parse(storage.data.get("my-app:chat")!);
    expect(saved.apiKey).toBe("sk-or-test");
    expect(saved.provider).toBe("openrouter");
    expect(form.hidden).toBe(true);
    chat.destroy();
  });
});

describe("mountAcpChat", () => {
  let storage: ReturnType<typeof memoryStorage>;
  beforeEach(() => {
    storage = memoryStorage({ "acp-web:chat:v1": JSON.stringify({ apiKey: "sk-test" }) });
  });

  test("streams a BYOK answer as Markdown and dispatches message and turn events", async () => {
    const seen: Record<string, unknown>[] = [];
    const el = host();
    const events: string[] = [];
    for (const name of ["acp-message", "acp-turn-end", "acp-connect"]) el.addEventListener(name, () => events.push(name));
    const chat = mountAcpChat(el, {
      storage,
      systemPrompt: () => "Be brief.",
      getContext: () => "Selected: face 3",
      fetch: byokFetch(
        [
          [
            { choices: [{ delta: { content: "## Plan\n\n- a\n" } }] },
            { choices: [{ delta: { content: "- b\n\n`code`" }, finish_reason: "stop" }] },
            { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
            "[DONE]",
          ],
        ],
        seen,
      ),
    });
    await chat.send("Hello <b>there</b>");
    const root = chat.shadowRoot;
    await until(() => root.querySelector(".msg-assistant h2"));
    expect(root.querySelector(".msg-assistant h2")?.textContent).toBe("Plan");
    expect(root.querySelectorAll(".msg-assistant li").length).toBe(2);
    // The user's text is text, never HTML, and carries the page context.
    const user = root.querySelector(".msg-user .text")!;
    expect(user.textContent).toBe("Hello <b>there</b>\nSelected: face 3");
    expect(root.querySelector(".msg-user b")).toBeNull();
    const body = seen[0] as { messages: { role: string; content: unknown }[] };
    expect(body.messages[0]).toEqual({ role: "system", content: "Be brief." });
    expect(JSON.stringify(body.messages[1])).toContain("Selected: face 3");
    expect(root.querySelector(".msg-assistant .meta")?.textContent).toContain("↑10 / ↓4 tokens");
    expect(events).toEqual(["acp-connect", "acp-message", "acp-message", "acp-turn-end"]);
    chat.destroy();
  });

  test("page tools run in the page and show as tool calls with events", async () => {
    const calls: unknown[] = [];
    const el = host();
    const toolEvents: string[] = [];
    el.addEventListener("acp-tool-call", (e) => toolEvents.push(`call:${(e as CustomEvent).detail.toolCall.title}`));
    el.addEventListener("acp-tool-result", (e) => toolEvents.push(`result:${(e as CustomEvent).detail.toolCall.status}`));
    const seen: Record<string, unknown>[] = [];
    const chat = mountAcpChat(el, {
      storage,
      toolRenderers: { set_color: ({ toolCall, element }) => (element.textContent = `color: ${JSON.stringify(toolCall.rawInput)}`) },
      fetch: byokFetch(
        [
          [
            {
              choices: [
                {
                  delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "set_color", arguments: '{"color":"red"}' } }] },
                  finish_reason: "tool_calls",
                },
              ],
            },
            "[DONE]",
          ],
          [{ choices: [{ delta: { content: "Done, it is red." }, finish_reason: "stop" }] }, "[DONE]"],
        ],
        seen,
      ),
    });
    chat.addTool({
      name: "set_color",
      description: "Sets the page color",
      inputSchema: { type: "object", properties: { color: { type: "string" } }, required: ["color"] },
      handler: ({ color }) => {
        calls.push(color);
        return { ok: true, color };
      },
    });
    await chat.send("make it red");
    const root = chat.shadowRoot;
    await until(() => root.querySelector(".msg-assistant .md p")?.textContent === "Done, it is red.");
    expect(calls).toEqual(["red"]);
    const tools = (seen[0] as { tools: { function: { name: string } }[] }).tools;
    expect(tools.map((t) => t.function.name)).toEqual(["set_color"]);
    expect(root.querySelector(".tool .status")?.className).toBe("status completed");
    expect(root.querySelector(".tool-custom")?.textContent).toBe('color: {"color":"red"}');
    expect(root.querySelector(".tool-body pre:last-child")?.textContent).toContain('"color": "red"');
    expect(toolEvents[0]).toStartWith("call:");
    expect(toolEvents).toContain("result:completed");
    chat.destroy();
  });

  /** A mock ACP v2 agent over a memory transport; `caps` are its session capabilities. */
  function mockAgent(caps: Record<string, unknown>, onPrompt: (send: (m: JsonRpcMessage) => void, id: unknown, ask: () => Promise<JsonRpcMessage>) => Promise<void>) {
    const [client, agent] = createMemoryTransportPair();
    const seenNew: Record<string, unknown>[] = [];
    let nextId = 100;
    const waiting = new Map<unknown, (m: JsonRpcMessage) => void>();
    const send = (m: JsonRpcMessage) => void agent.send(m);
    agent.onMessage((msg) => {
      if (!("method" in msg) && "id" in msg) {
        waiting.get(msg.id)?.(msg);
        return;
      }
      if (!("method" in msg) || !("id" in msg)) return;
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "mock", title: "Mock Agent", version: "1" }, capabilities: { session: caps } } });
      } else if (msg.method === "session/new") {
        seenNew.push(msg.params as Record<string, unknown>);
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
      } else if (msg.method === "session/prompt") {
        const ask = () =>
          new Promise<JsonRpcMessage>((resolve) => {
            const id = nextId++;
            waiting.set(id, resolve);
            send({
              jsonrpc: "2.0",
              id,
              method: "session/request_permission",
              params: {
                sessionId: "s1",
                title: "Run rm -rf build",
                subject: { type: "command", command: "rm -rf build", cwd: "/tmp/p" },
                options: [
                  { optionId: "yes", name: "Allow once", kind: "allow_once" },
                  { optionId: "no", name: "Reject", kind: "reject_once" },
                ],
              },
            });
          });
        void onPrompt(send, msg.id, ask);
      }
    });
    return { transport: client, seenNew };
  }

  const finish = (send: (m: JsonRpcMessage) => void, id: unknown, text: string) => {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text } } } });
    send({ jsonrpc: "2.0", id: id as number, result: { messageId: "u1" } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
  };

  test("permission requests show in the chat and answer with the user's choice", async () => {
    let answer: JsonRpcMessage | null = null;
    const agent = mockAgent({ mcp: { acp: {} } }, async (send, id, ask) => {
      answer = await ask();
      finish(send, id, "ok");
    });
    const chat = mountAcpChat(host(), {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => agent.transport,
    });
    const sending = chat.send("clean up");
    const root = chat.shadowRoot;
    await until(() => root.querySelector(".permission"));
    const card = root.querySelector(".permission")!;
    expect(card.textContent).toContain("Run rm -rf build");
    expect(card.querySelector("pre")?.textContent).toBe("$ rm -rf build\n(in /tmp/p)");
    const buttons = Array.from(card.querySelectorAll("button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Allow once", "Reject"]);
    buttons[1]!.click();
    await sending;
    expect((answer as unknown as { result: unknown }).result).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    expect(root.querySelector(".permission")).toBeNull();
    chat.destroy();
  });

  test("a new session cancels an open permission request", async () => {
    let answer: JsonRpcMessage | null = null;
    const agent = mockAgent({}, async (_send, _id, ask) => {
      answer = await ask();
    });
    const chat = mountAcpChat(host(), {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => agent.transport,
    });
    void chat.send("go");
    await until(() => chat.shadowRoot.querySelector(".permission"));
    chat.newSession();
    expect(chat.shadowRoot.querySelector(".permission")).toBeNull();
    chat.destroy();
    // The transport closed with the session: the answer never reached the agent, nothing was allowed.
    expect(answer).toBeNull();
  });

  test("an agent without MCP over ACP gets a visible notice, an event and toolsAvailable false", async () => {
    const agent = mockAgent({}, async (send, id) => finish(send, id, "hi"));
    const el = host();
    let event: { servers: string[]; agent: string } | null = null;
    el.addEventListener("acp-tools-unavailable", (e) => (event = (e as CustomEvent).detail));
    const chat = mountAcpChat(el, {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => agent.transport,
      systemPrompt: "Use the page tools.",
      tools: [{ name: "ping", handler: () => "pong" }],
    });
    await chat.connect();
    await until(() => chat.toolsAvailable !== null);
    expect(chat.toolsAvailable).toBe(false);
    expect(event!).toEqual({ servers: ["page"], agent: "Mock Agent" });
    const notices = Array.from(chat.shadowRoot.querySelectorAll(".notice")).map((n) => n.textContent);
    expect(notices[0]).toContain("can't use this page's tools");
    expect(notices[1]).toContain("doesn't accept a system prompt");
    // Not sent to an agent that can't take them.
    expect(agent.seenNew[0]!.mcpServers).toEqual([]);
    chat.destroy();
  });

  test("an agent with MCP over ACP gets the page tools as a server", async () => {
    const agent = mockAgent({ mcp: { acp: {} }, systemPrompt: {} }, async (send, id) => finish(send, id, "hi"));
    const chat = mountAcpChat(host(), {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => agent.transport,
      tools: [{ name: "ping", handler: () => "pong" }],
    });
    await chat.connect();
    expect(chat.toolsAvailable).toBe(true);
    expect(chat.shadowRoot.querySelector(".notice")).toBeNull();
    expect((agent.seenNew[0]!.mcpServers as { type: string; name: string }[]).map((s) => [s.type, s.name])).toEqual([["acp", "page"]]);
    chat.destroy();
  });

  test("<acp-chat> in the page keeps options set before defineAcpChatElement()", () => {
    const el = document.createElement("div");
    el.innerHTML = '<acp-chat-early title="Early"></acp-chat-early>';
    document.body.append(el);
    const early = el.firstElementChild as HTMLElement & { options: unknown; chat: { shadowRoot: ShadowRoot } | null };
    early.options = { storage, badge: "set early", placeholder: "Ask the box" };
    defineAcpChatElement("acp-chat-early");
    expect(early.chat).not.toBeNull();
    expect(early.chat!.shadowRoot.querySelector(".badge")?.textContent).toBe("set early");
    expect((early.chat!.shadowRoot.querySelector("textarea") as HTMLTextAreaElement).placeholder).toBe("Ask the box");
    // Without options it still mounts (with the defaults).
    const plain = document.createElement("acp-chat-early") as HTMLElement & { options: unknown; chat: unknown };
    expect(plain.options).toEqual({});
    document.body.append(plain);
    expect(plain.chat).not.toBeNull();
    (early.chat as unknown as { destroy(): void }).destroy();
    (plain.chat as { destroy(): void }).destroy();
  });

  test("closable chats open and close with events; <acp-chat> mounts itself", async () => {
    const el = host();
    const seen: string[] = [];
    el.addEventListener("acp-open", () => seen.push("open"));
    el.addEventListener("acp-close", () => seen.push("close"));
    const chat = mountAcpChat(el, { storage: memoryStorage(), closable: true });
    expect(chat.isOpen).toBe(false);
    expect(el.hasAttribute("open")).toBe(false);
    chat.open();
    expect(el.hasAttribute("open")).toBe(true);
    (chat.shadowRoot.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click();
    expect(seen).toEqual(["open", "close"]);
    chat.destroy();

    defineAcpChatElement();
    const custom = document.createElement("acp-chat") as HTMLElement & { chat: unknown; options: unknown };
    custom.setAttribute("title", "Demo");
    custom.options = { storage: memoryStorage() };
    document.body.append(custom);
    expect(custom.chat).not.toBeNull();
    expect(custom.shadowRoot?.querySelector(".title-text")?.textContent).toBe("Demo");
    custom.remove();
  });
});

describe("code highlighting (@pierre/highlights, optional)", () => {
  const codeAnswer = (lang: string, code: string) =>
    byokFetch([[{ choices: [{ delta: { content: "```" + lang + "\n" + code + "\n```\n" }, finish_reason: "stop" }] }, "[DONE]"]]);
  const keyStorage = () => memoryStorage({ "acp-web:chat:v1": JSON.stringify({ apiKey: "sk-test" }) });
  const code = (chat: { shadowRoot: ShadowRoot }) => chat.shadowRoot.querySelector(".msg-assistant pre code");

  test("off by default: code stays plain and @pierre/highlights is never imported", async () => {
    const chat = mountAcpChat(host(), { storage: keyStorage(), fetch: codeAnswer("ts", "const x = 1;") });
    await chat.send("code please");
    await until(() => code(chat));
    await new Promise((r) => setTimeout(r, 50));
    expect(code(chat)!.querySelector("span[style]")).toBeNull();
    expect(highlightsImports).toBe(0);
    chat.destroy();
  });

  test("highlight: true loads core and the language on first use; output stays safe", async () => {
    const source = 'const x = "<img src=x onerror=alert(1)>"; // <script>alert(2)</script>';
    const chat = mountAcpChat(host(), { storage: keyStorage(), highlight: true, fetch: codeAnswer("ts", source) });
    expect(highlightsImports).toBe(0); // nothing before a code block
    await chat.send("code please");
    await until(() => code(chat)?.querySelector("span[style]"), 5000);
    expect(highlightsImports).toBe(1);
    const el = code(chat)!;
    expect(el.textContent).toBe(`${source}\n`);
    assertInert(chat.shadowRoot.querySelector(".msg-assistant")!);
    expect(el.querySelector("img, script")).toBeNull();
    expect(el.querySelector("span[style]")!.getAttribute("style")).toContain("light-dark(");
    chat.destroy();
  });

  test("an unknown language and a failing load leave the code plain", async () => {
    const unknown = mountAcpChat(host(), { storage: keyStorage(), highlight: true, fetch: codeAnswer("brainfuck", "+++[>++<-]") });
    await unknown.send("code");
    await until(() => code(unknown));
    await new Promise((r) => setTimeout(r, 100));
    expect(code(unknown)!.querySelector("span[style]")).toBeNull();
    expect(code(unknown)!.textContent).toBe("+++[>++<-]\n");
    unknown.destroy();

    let loads = 0;
    const failing = mountAcpChat(host(), {
      storage: keyStorage(),
      highlight: { langs: ["python"], load: async () => { loads++; throw new Error("offline"); } },
      fetch: codeAnswer("py", "print('hi')"),
    });
    await failing.send("code");
    await until(() => code(failing));
    await new Promise((r) => setTimeout(r, 50));
    expect(loads).toBeGreaterThan(0);
    expect(code(failing)!.textContent).toBe("print('hi')\n");
    failing.destroy();
  });
});

describe("diff view", () => {
  const patch = [
    "diff --git a/src/app.ts b/src/app.ts",
    "index 1111111..2222222 100644",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,3 +1,3 @@",
    " const a = 1;",
    "-const b = '<img src=x onerror=alert(1)>';",
    "+const b = '<script>alert(2)</script>';",
    "-- a removed line that looks like a header",
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1 +1 @@",
    "-old",
    "+new",
  ].join("\n");

  test("file list, patch per file, hunks and +/- lines, all as text", () => {
    const el = document.createElement("div");
    renderDiffView(
      {
        type: "diff",
        changes: [
          { operation: "modify", path: "src/app.ts" },
          { operation: "rename", fromPath: "old.md", toPath: "README.md" },
          { operation: "add", path: "logo.png", fileType: "binary" },
        ],
        patch: { format: "git_patch", content: patch },
      },
      el,
    );
    assertInert(el);
    expect(el.querySelector("img, script")).toBeNull();
    const files = Array.from(el.querySelectorAll(".diff-files li")).map((li) => li.textContent);
    expect(files).toEqual(["Msrc/app.ts", "Rold.md → README.md", "Alogo.pngbinary"]);
    const sections = Array.from(el.querySelectorAll(".diff-file"));
    expect(sections.map((d) => d.querySelector(".diff-path")!.textContent)).toEqual(["src/app.ts", "README.md"]);
    const first = sections[0]!;
    expect(first.querySelector(".diff-line.hunk")!.textContent).toBe("@@ -1,3 +1,3 @@");
    expect(Array.from(first.querySelectorAll(".diff-line.del .diff-code")).map((l) => l.textContent)).toEqual([
      "const b = '<img src=x onerror=alert(1)>';",
      "- a removed line that looks like a header",
    ]);
    expect(first.querySelector(".diff-line.add .diff-code")!.textContent).toBe("const b = '<script>alert(2)</script>';");
    expect((first as HTMLDetailsElement).open).toBe(true);
  });

  test("ACP v1 old/new text, and long patches start folded", () => {
    const el = document.createElement("div");
    renderDiffView({ type: "diff", path: "a.txt", oldText: "<b>old</b>", newText: "new" }, el);
    expect(Array.from(el.querySelectorAll(".diff-text")).map((p) => p.textContent)).toEqual(["<b>old</b>", "new"]);
    expect(el.querySelector("b")).toBeNull();
    const long = document.createElement("div");
    const lines = Array.from({ length: 200 }, (_, i) => `+line ${i}`);
    renderDiffView({ type: "diff", changes: [], patch: { format: "git_patch", content: `--- /dev/null\n+++ b/x.txt\n@@ -0,0 +1,200 @@\n${lines.join("\n")}` } }, long);
    expect((long.querySelector(".diff-file") as HTMLDetailsElement).open).toBe(false);
    // Wrong hunk counts: the next file header still starts a new file.
    const wrong = document.createElement("div");
    renderDiffView({ type: "diff", changes: [], patch: { format: "git_patch", content: "diff --git a/a b/a\n@@ -1,9 +1,9 @@\n-a\n+b\ndiff --git a/c b/c\n@@ -1 +1 @@\n-c\n+d" } }, wrong);
    expect(Array.from(wrong.querySelectorAll(".diff-file .diff-path")).map((p) => p.textContent)).toEqual(["a", "c"]);
    expect(long.querySelectorAll(".diff-line.add").length).toBe(200);
  });

  test("diff content of a tool call shows in its card; renderDiff replaces the view", async () => {
    const diff = { type: "diff", changes: [{ operation: "modify", path: "a.ts" }], patch: { format: "git_patch", content: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b" } };
    const [client, agent] = createMemoryTransportPair();
    agent.onMessage((msg) => {
      if (!("method" in msg) || !("id" in msg)) return;
      const send = (m: JsonRpcMessage) => void agent.send(m);
      const update = (u: unknown) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } });
      if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "m", version: "1" }, capabilities: {} } });
      else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
      else if (msg.method === "session/prompt") {
        send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "u1" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "t1", title: "Edit a.ts", kind: "edit", status: "completed", content: [diff] });
        update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
      }
    });
    const seen: unknown[] = [];
    const chat = mountAcpChat(host(), {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => client,
    });
    await chat.send("edit");
    await until(() => chat.shadowRoot.querySelector(".tool-diffs .diff-file"));
    expect(chat.shadowRoot.querySelector(".tool-diffs .diff-line.add")!.textContent).toBe("+b");
    expect(chat.store!.getSnapshot().messages.at(-1)!.toolCalls[0]!.diffs).toEqual([diff] as never);
    chat.destroy();

    const [client2, agent2] = createMemoryTransportPair();
    agent2.onMessage((msg) => {
      if (!("method" in msg) || !("id" in msg)) return;
      const send = (m: JsonRpcMessage) => void agent2.send(m);
      if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "m", version: "1" }, capabilities: {} } });
      else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
      else if (msg.method === "session/prompt") {
        send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "u1" } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "Edit", status: "completed", content: [diff] } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
      }
    });
    const custom = mountAcpChat(host(), {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => client2,
      renderDiff: (d, el) => {
        seen.push(d);
        el.textContent = "custom diff";
      },
    });
    await custom.send("edit");
    await until(() => seen.length > 0);
    expect(custom.shadowRoot.querySelector(".tool-diffs")!.textContent).toBe("custom diff");
    custom.destroy();
  });
});
