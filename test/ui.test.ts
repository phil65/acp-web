import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { AcpTransport, ContentBlock, FetchLike, JsonRpcMessage, RequestPermissionRequest } from "../src/index.js";
import type { AcpChat, AcpChatOptions } from "../src/ui/index.js";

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

const { AcpSessionStore, createMemoryTransportPair } = await import("../src/index.js");
const ui = await import("../src/ui/index.js");
const { createLazyHighlighter } = await import("../src/ui/highlight.js");
const md = await import("../src/ui/markdown.js");
const { loadHighlights } = await import("../src/ui/highlight-modules.js");
const fmt = await import("../src/ui/format.js");
const {
  mountAcpChat,
  defineAcpChatElement,
  createMarkdownView,
  safeMarkdownUrl,
  loadSettings,
  defaultSettings,
  renderDiffView,
} = ui;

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

const composerInput = (chat: { shadowRoot: ShadowRoot }) => chat.shadowRoot.querySelector("textarea")!;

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
    expect(
      Array.from(a.attributes)
        .map((x) => x.name)
        .sort(),
    ).toEqual(["data-markdown", "href", "rel", "target", "title"]);
  });

  test("images in the Markdown are not loaded unless allowed", async () => {
    const el = await renderMd("![x](https://tracker.example/p.png?d=secret) ![y](data:image/png;base64,AAAA)");
    expect(el.querySelector("img")).toBeNull();
    const allowed = document.createElement("div");
    const view = createMarkdownView(allowed, { allowRemoteImages: true });
    view.update("![x](https://cdn.example/p.png) ![y](data:image/png;base64,AAAA)", false);
    expect(Array.from(allowed.querySelectorAll("img")).map((i) => i.getAttribute("src"))).toEqual([
      "https://cdn.example/p.png",
    ]);
  });

  test("HTML split across stream chunks stays inert at every step", async () => {
    const el = document.createElement("div");
    const view = createMarkdownView(el);
    const chunks = [
      "Hello <im",
      "g src=x on",
      "error=alert(1)> and <scr",
      "ipt>alert(2)</sc",
      "ript> [x](javas",
      "cript:alert(3)) **do",
      "ne**",
    ];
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

describe("usage line", () => {
  test("shows the total when the agent does not split input and output", () => {
    expect(fmt.usageLine({ totalTokens: 15, inputTokens: 12, outputTokens: 3 }, null, []).text).toBe("↑12 / ↓3 tok");
    expect(fmt.usageLine({ totalTokens: 15 }, null, []).text).toBe("15 tok");
    expect(fmt.usageLine({ totalTokens: 15, inputTokens: 12 }, null, []).text).toBe("15 tok");
    // A sum of calls of which only some were split: the split would hide most of the tokens.
    expect(fmt.usageLine({ totalTokens: 5010, inputTokens: 7, outputTokens: 3 }, null, []).text).toBe("5010 tok");
    expect(fmt.formatTurnUsage({ totalTokens: 15, thoughtTokens: 4 })).toBe("15 tokens (4 reasoning)");
  });

  test("the tooltip has the session's token total", () => {
    const context = {
      used: 10,
      size: 100,
      cost: null,
      cumulativeUsage: { totalTokens: 900, inputTokens: 700, outputTokens: 200 },
    };
    expect(fmt.usageLine(null, context, []).title).toBe(
      "Context: 10 of 100 tokens\nSession tokens so far: ↑700 / ↓200 tokens",
    );
  });

  test("quotaPage: an exhausted pool's page first, web links only", () => {
    const meters: never[] = [];
    expect(fmt.quotaPage([])).toBeNull();
    expect(fmt.quotaPage([{ poolId: "a", meters, url: "javascript:alert(1)" }])).toBeNull();
    expect(
      fmt.quotaPage([
        { poolId: "a", meters },
        { poolId: "b", label: "B", meters, url: "https://example.com/b" },
        { poolId: "c", meters, url: "https://example.com/c", state: "exhausted" },
      ]),
    ).toEqual({ url: "https://example.com/c", label: "c" });
  });
});

describe("settings storage", () => {
  test("loads saved string fields over the defaults and ignores the rest", () => {
    const store = memoryStorage({ k: JSON.stringify({ apiKey: "sk-1", mode: "bridge", evil: "x", model: 5 }) });
    const s = loadSettings(store, "k", defaultSettings());
    expect(s.apiKey).toBe("sk-1");
    expect(s.mode).toBe("bridge");
    expect(s.model).toBe(defaultSettings().model);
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

  test("the presets' default model is one of their models", () => {
    for (const p of ui.DEFAULT_PROVIDERS) if (!p.custom) expect(p.models!.map((m) => m.id)).toContain(p.defaultModel);
  });

  test("OpenRouter gets the app's name and the page's address without its query and hash", () => {
    const headers = ui.DEFAULT_PROVIDERS.find((p) => p.id === "openrouter")!.headers!;
    history.replaceState(null, "", "/demo/?token=secret#part");
    try {
      expect(headers({ appName: "Demo" })).toEqual({
        "HTTP-Referer": "https://demo.example/demo/",
        "X-OpenRouter-Title": "Demo",
      });
    } finally {
      history.replaceState(null, "", "/");
    }
    expect(headers({ appName: "Demo", appUrl: "https://app.test" })["HTTP-Referer"]).toBe("https://app.test");
  });

  test("a saved default that was retired is replaced, a picked model and an app's own preset are not", () => {
    const model = (saved: object, options = {}) => {
      const chat = mountAcpChat(host(), {
        storage: memoryStorage({ k: JSON.stringify(saved) }),
        storageKey: "k",
        ...options,
      });
      const { settings } = chat;
      chat.destroy();
      return settings.model;
    };
    const old = { provider: "anthropic", model: "claude-sonnet-4-20250514" };
    expect(model(old)).not.toBe(old.model);
    expect(model(old)).toBe(ui.DEFAULT_PROVIDERS.find((p) => p.id === "anthropic")!.defaultModel);
    expect(model({ ...old, model: "claude-opus-4-8" })).toBe("claude-opus-4-8");
    const providers = [{ id: "anthropic", label: "Proxy", baseUrl: "https://proxy.example/v1", defaultModel: "x" }];
    expect(model(old, { providers })).toBe(old.model);
  });

  test("a default the provider's list lacks gives way to a listed preset model, and that is saved", async () => {
    const providers = [
      {
        id: "p",
        label: "P",
        baseUrl: "https://p.example/v1",
        defaultModel: "retired",
        models: [{ id: "retired" }, { id: "gone-too" }, { id: "current" }],
      },
    ];
    const asked: unknown[] = [];
    const fetch: FetchLike = async (url, init) => {
      if (String(url).endsWith("/models"))
        return new NativeResponse(JSON.stringify({ data: [{ id: "a" }, { id: "current" }] }));
      asked.push(JSON.parse(String(init?.body)).model);
      return sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]);
    };
    const run = async (model?: string) => {
      const storage = memoryStorage({ k: JSON.stringify({ apiKey: "key", ...(model ? { model } : {}) }) });
      const chat = mountAcpChat(host(), { storage, storageKey: "k", providers, fetch });
      await chat.connect();
      await until(() => JSON.stringify(chat.store!.getSnapshot().configOptions).includes('"a"'));
      await chat.send("hi");
      const { settings } = chat;
      chat.destroy();
      return [asked.pop(), settings.model, JSON.parse(storage.data.get("k")!).model];
    };
    expect(await run()).toEqual(["current", "current", "current"]);
    expect(await run("my-own")).toEqual(["my-own", "my-own", "my-own"]); // picked by the user: stays
  });

  test("a second tab saves only what is changed in it", async () => {
    const storage = memoryStorage({ k: JSON.stringify({ apiKey: "old", model: "m1" }) });
    const saved = () => JSON.parse(storage.data.get("k")!);
    const list = { data: ["m1", "m2", "m3"].map((id) => ({ id })) };
    const fetch: FetchLike = async () => new NativeResponse(JSON.stringify(list), { status: 200 });
    const open = () => mountAcpChat(host(), { storage, storageKey: "k", fetch });
    const [first, second] = [open(), open()];
    const pick = async (chat: AcpChat, model: string) => {
      await chat.connect();
      await chat.store!.setModel(model);
    };
    first.updateSettings({ apiKey: "new" });
    await pick(second, "m2");
    expect(saved()).toMatchObject({ apiKey: "new", model: "m2" });
    // The first tab changes the provider: a model of the old one means nothing there.
    first.updateSettings({ provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "llama3.3" });
    await pick(second, "m3");
    expect(saved()).toMatchObject({ apiKey: "new", provider: "ollama", model: "llama3.3" });
    first.destroy();
    second.destroy();
  });
});

describe("a message or connection that fails", () => {
  type Agent = { refuse: string | null; prompts: string[]; drop(): void; connect(): AcpTransport };
  /** An agent that takes a prompt, or answers it with the error `refuse`; `queue` leaves later ones waiting. */
  function agentThat({ queue = false, image = false } = {}): Agent {
    const agent: Agent = {
      refuse: null,
      prompts: [],
      drop: () => {},
      connect() {
        const [client, side] = createMemoryTransportPair();
        const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
        side.onMessage((raw) => {
          const { id, method, params } = raw as unknown as { id: number; method: string; params: { prompt: object[] } };
          const prompt = {
            embeddedContext: {},
            ...(image ? { image: {} } : {}),
            ...(queue ? { delivery: { queue: {} } } : {}),
          };
          if (method === "initialize")
            send({
              id,
              result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: { session: { prompt } } },
            });
          if (method === "session/new") send({ id, result: { sessionId: "s" } });
          if (method !== "session/prompt") return;
          if (agent.refuse) return send({ id, error: { code: -32000, message: agent.refuse } });
          agent.prompts.push(params.prompt.map((b) => (b as { text?: string; type: string }).text ?? "+").join("|"));
          if (queue && agent.prompts.length > 1) return;
          send({ id, result: { messageId: `u${id}` } });
          const update = { sessionUpdate: "state_update", state: queue ? "running" : "idle", stopReason: "end_turn" };
          send({ method: "session/update", params: { sessionId: "s", update } });
        });
        agent.drop = () => side.close();
        return client;
      },
    };
    return agent;
  }
  const mount = (createTransport: () => AcpTransport, options: object = {}) =>
    mountAcpChat(host(), {
      createTransport,
      modes: ["http"],
      defaultSettings: { httpUrl: "https://agent.example/" },
      storage: null,
      ...options,
    });
  const write = (chat: AcpChat, text: string) => {
    const input = composerInput(chat);
    input.value = text;
    chat.shadowRoot.querySelector<HTMLFormElement>("form.composer")!.requestSubmit();
    return input;
  };
  const errorOf = (chat: AcpChat) => chat.shadowRoot.querySelector(".error")!.textContent;

  test("without an API key a message goes back into the input, with its screenshot", async () => {
    const attachments = [{ label: "View", capture: () => "data:image/png;base64,AAAA" }];
    const chat = mountAcpChat(host(), { storage: null, attachments });
    const box = chat.shadowRoot.querySelector<HTMLInputElement>(".attach input")!;
    box.checked = true;
    const input = write(chat, "a long message");
    expect(input.value).toBe("");
    await until(() => input.value);
    expect([input.value, box.checked]).toEqual(["a long message", true]);
    expect(errorOf(chat)).toContain("API key");
    chat.destroy();
  });

  test("a message the agent refuses: text and resources go back, and can be sent again", async () => {
    const agent = agentThat();
    agent.refuse = "Rate limit";
    const chat = mount(agent.connect, { resources: [{ uri: "p://r", name: "R", read: () => "r" }] });
    const input = composerInput(chat);
    input.value = "@R";
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new Event("input"));
    chat.shadowRoot.querySelector<HTMLElement>(".menu-item")!.click();
    write(chat, "first");
    // What the user types on with meanwhile stays where it is.
    input.value = "typing on";
    input.setSelectionRange(3, 3);
    await until(() => input.value !== "typing on");
    expect([input.value, input.selectionStart]).toEqual(["typing on\n\nfirst", 3]);
    expect(chat.shadowRoot.querySelectorAll(".res-chips .res-chip")).toHaveLength(1);
    agent.refuse = null;
    write(chat, "first");
    await until(() => agent.prompts.length);
    expect(agent.prompts).toEqual(["first|+"]);
    expect([input.value, errorOf(chat)]).toEqual(["", ""]);
    chat.destroy();
  });

  test("the connection fails: the message is not shown as waiting any more", async () => {
    const chat = mount(() => {
      throw new Error("bridge down");
    });
    const input = write(chat, "first");
    await until(() => input.value);
    expect(input.value).toBe("first");
    expect(chat.store!.getSnapshot().pending).toEqual([]);
    expect(chat.shadowRoot.querySelector(".msg-user")).toBeNull();
    // Text an app sends is not the user's: it stays out of the input.
    input.value = "";
    await chat.send("from the page");
    expect(input.value).toBe("");
    chat.destroy();
  });

  test("a queued message goes back when the connection is lost, but not with a new conversation", async () => {
    for (const lose of [true, false]) {
      const agent = agentThat({ queue: true });
      const chat = mount(agent.connect);
      const input = write(chat, "one");
      await until(() => chat.store?.getSnapshot().messages.length);
      write(chat, "two");
      await until(() => agent.prompts.length === 2);
      if (lose) agent.drop();
      else chat.newSession();
      await new Promise((r) => setTimeout(r, 0));
      expect(input.value).toBe(lose ? "two" : "");
      chat.destroy();
    }
  });

  test("a lost connection ends the running turn and its tool calls, and the dot is not green any more", async () => {
    const agent = agentThat({ queue: true });
    let update!: (u: object) => void;
    const chat = mount(() => {
      const transport = agent.connect();
      const onMessage: AcpTransport["onMessage"] = (listener) => {
        update = (u) => listener({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: u } });
        return transport.onMessage(listener);
      };
      return { ...transport, onMessage };
    });
    const events: string[] = [];
    chat.element.addEventListener("acp-tool-result", (e) => {
      events.push((e as CustomEvent<{ toolCall: { status: string } }>).detail.toolCall.status);
    });
    chat.element.addEventListener("acp-turn-end", (e) => {
      events.push((e as CustomEvent<{ stopReason: string }>).detail.stopReason);
    });
    const $ = (selector: string) => chat.shadowRoot.querySelector<HTMLElement>(selector)!;
    write(chat, "build");
    await until(() => chat.store?.getSnapshot().messages.length);
    update({ sessionUpdate: "tool_call_update", toolCallId: "t", title: "build", status: "in_progress" });
    expect([$(".dot").className, $(".tool .status").className]).toEqual(["dot ok", "status in_progress"]);
    agent.drop();
    await until(() => events.length);
    expect(events).toEqual(["failed", "error"]);
    expect([$(".dot").className, $(".tool .status").className]).toEqual(["dot ", "status failed"]);
    expect($(".dot").title).toStartWith("Connection lost");
    expect($(".note").textContent).toBe("Stopped by an error.");
    chat.destroy();
  });

  test("images go only to agents that take them, and need no text", async () => {
    const attachments = [{ label: "View", capture: () => "data:image/png;base64,AAAA" }];
    for (const image of [true, false]) {
      const agent = agentThat({ image });
      const chat = mount(agent.connect, { attachments });
      const events: { name: string; source: string; sentAs: string }[] = [];
      chat.element.addEventListener("acp-context-fallback", (e) => events.push((e as CustomEvent).detail));
      const box = chat.shadowRoot.querySelector<HTMLInputElement>(".attach input")!;
      box.checked = true;
      write(chat, "look");
      await until(() => agent.prompts.length && chat.store!.getSnapshot().status === "ready");
      box.checked = true;
      write(chat, "");
      await until(() => (image ? agent.prompts.length : events.length) === 2);
      expect(agent.prompts).toEqual(image ? ["look|+", "+"] : ["look"]);
      const notices = Array.from(chat.shadowRoot.querySelectorAll(".notice"), (el) => el.textContent);
      expect(notices).toEqual(image ? [] : ["a doesn't accept images, so “View” was not sent."]);
      expect(events.map(({ name, source, sentAs }) => [name, source, sentAs])).toEqual(
        image ? [] : Array(2).fill(["View", "attachment", "omitted"]),
      );
      chat.destroy();
    }
  });

  test("a page prompt goes back as it was typed, or into its form", async () => {
    const agent = agentThat();
    agent.refuse = "no";
    const args = ["a", "b"].map((name) => ({ name, required: true }));
    const prompts = [
      { name: "hello", template: "Hello!" },
      { name: "form", arguments: args, template: "{a} {b}" },
    ];
    const chat = mount(agent.connect, { prompts });
    const input = write(chat, "/hello and more");
    expect(input.value).toBe("");
    await until(() => input.value);
    expect(input.value).toBe("/hello and more");
    write(chat, "/form");
    const fields = () => Array.from(chat.shadowRoot.querySelectorAll<HTMLInputElement>(".prompt-args input"));
    fields().forEach((el, i) => (el.value = `v${i}`));
    chat.shadowRoot.querySelector<HTMLElement>(".prompt-args button.primary")!.click();
    expect(fields()).toEqual([]);
    await until(() => fields().length);
    expect(fields().map((el) => el.value)).toEqual(["v0", "v1"]);
    chat.destroy();
  });
});

describe("reading along", () => {
  /** A chat whose list has sizes (happy-dom has no layout); `grow` is what the browser does after drawing. */
  function tallChat() {
    let resized = () => {};
    const Native = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const chat = mountAcpChat(host(), { storage: null });
    globalThis.ResizeObserver = Native;
    const list = chat.shadowRoot.querySelector<HTMLElement>(".messages")!;
    const size = { height: 500, top: 0 };
    Object.defineProperties(list, {
      clientHeight: { value: 500 },
      scrollHeight: { get: () => size.height },
      scrollTop: { get: () => size.top, set: (v: number) => (size.top = Math.min(v, size.height - 500)) },
    });
    return {
      chat,
      grow(by: number) {
        size.height += by;
        resized();
      },
      scroll(to: number) {
        list.scrollTop = to;
        list.dispatchEvent(new Event("scroll"));
      },
      left: () => size.height - 500 - size.top,
      list,
    };
  }

  test("the list follows what is drawn later, however much, until the user scrolls up", () => {
    const { chat, grow, scroll, left, list } = tallChat();
    grow(300);
    grow(2000);
    expect(left()).toBe(0);
    scroll(2290); // a little is enough
    grow(100);
    expect(left()).toBe(110);
    scroll(2360); // back near the end
    grow(700);
    expect(left()).toBe(0);
    list.scrollTop = 1000; // the scroll event has not come yet
    grow(100);
    expect(list.scrollTop).toBe(1000);
    chat.destroy();
  });

  test("a card opened at the end keeps its place", () => {
    const { chat, grow, left, list } = tallChat();
    grow(1000);
    const summary = list.appendChild(document.createElement("details")).appendChild(document.createElement("summary"));
    summary.click();
    grow(400);
    expect(left()).toBe(400);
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
    for (const name of ["acp-message", "acp-turn-end", "acp-connect"])
      el.addEventListener(name, () => events.push(name));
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

  test("links a quota pool's usage page next to the usage line, web links only", async () => {
    let pools: unknown[] = [
      { poolId: "plan", label: "Plan", url: "https://example.com/usage", meters: [{ meterId: "m", usedPercent: 40 }] },
    ];
    const [client, agent] = createMemoryTransportPair();
    agent.onMessage((msg) => {
      if (!("method" in msg) || !("id" in msg)) return;
      const send = (m: JsonRpcMessage) => void agent.send(m);
      if (msg.method === "initialize")
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: 2, info: { name: "m", version: "1" }, capabilities: { quota: {} } },
        });
      else if (msg.method === "quota/status") send({ jsonrpc: "2.0", id: msg.id, result: { pools } });
      else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
    });
    const chat = mountAcpChat(host(), {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => client,
    });
    await chat.connect();
    const link = () => chat.shadowRoot.querySelector<HTMLAnchorElement>("a.usage-page")!;
    await until(() => !link().hidden);
    expect(link().getAttribute("href")).toBe("https://example.com/usage");
    expect(link().target).toBe("_blank");
    expect(link().rel).toBe("noopener noreferrer");
    expect(chat.shadowRoot.querySelector(".usage")!.textContent).toBe("Plan 40%");
    // A snapshot whose link is not a web link: no link at all.
    pools = [
      { poolId: "plan", label: "Plan", url: "javascript:alert(1)", meters: [{ meterId: "m", usedPercent: 41 }] },
    ];
    void agent.send({ jsonrpc: "2.0", method: "quota/status_update", params: { pools } });
    await until(() => link().hidden);
    expect(link().hasAttribute("href")).toBe(false);
    chat.destroy();
  });

  test("page tools run in the page and show as tool calls with events", async () => {
    const calls: unknown[] = [];
    const el = host();
    const toolEvents: string[] = [];
    el.addEventListener("acp-tool-call", (e) => toolEvents.push(`call:${(e as CustomEvent).detail.toolCall.title}`));
    el.addEventListener("acp-tool-result", (e) =>
      toolEvents.push(`result:${(e as CustomEvent).detail.toolCall.status}`),
    );
    const seen: Record<string, unknown>[] = [];
    const chat = mountAcpChat(el, {
      storage,
      toolRenderers: {
        set_color: ({ toolCall, element }) => (element.textContent = `color: ${JSON.stringify(toolCall.rawInput)}`),
      },
      fetch: byokFetch(
        [
          [
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "c1",
                        type: "function",
                        function: { name: "set_color", arguments: '{"color":"red"}' },
                      },
                    ],
                  },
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
  function mockAgent(
    caps: Record<string, unknown>,
    onPrompt: (
      send: (m: JsonRpcMessage) => void,
      id: unknown,
      ask: (request?: object) => Promise<JsonRpcMessage>,
    ) => Promise<void>,
    init?: object,
  ) {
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
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: init ?? {
            protocolVersion: 2,
            info: { name: "mock", title: "Mock Agent", version: "1" },
            capabilities: { session: caps },
          },
        });
      } else if (msg.method === "session/new") {
        seenNew.push(msg.params as Record<string, unknown>);
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
      } else if (msg.method === "session/prompt") {
        const ask = (request?: object) =>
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
                ...request,
              },
            });
          });
        void onPrompt(send, msg.id, ask);
      }
    });
    return { transport: client, seenNew };
  }

  const finish = (send: (m: JsonRpcMessage) => void, id: unknown, text: string) => {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text } },
      },
    });
    send({ jsonrpc: "2.0", id: id as number, result: { messageId: "u1" } });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } },
    });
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
    expect((answer as unknown as { result: unknown }).result).toEqual({
      outcome: { outcome: "selected", optionId: "no" },
    });
    expect(root.querySelector(".permission")).toBeNull();
    chat.destroy();
  });

  test("a permission request the agent withdraws leaves the chat", async () => {
    let answer: JsonRpcMessage | null = null;
    let withdraw!: () => void;
    const agent = mockAgent({}, async (send, id, ask) => {
      withdraw = () => send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 100 } });
      answer = await ask();
      finish(send, id, "ok");
    });
    const chat = mountAcpChat(host(), {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => agent.transport,
    });
    const sending = chat.send("clean up");
    await until(() => chat.shadowRoot.querySelector(".permission"));
    withdraw();
    await sending;
    expect(chat.shadowRoot.querySelector(".permission")).toBeNull();
    expect((answer as unknown as { result: unknown }).result).toEqual({ outcome: { outcome: "cancelled" } });
    chat.destroy();
  });

  test("an image opens from the keyboard too, in a dialog that can be closed", async () => {
    const image = { type: "image", mimeType: "image/png", data: "AAAA" };
    const agent = mockAgent({}, async (send, id) => {
      const update = { sessionUpdate: "agent_message", messageId: "a", content: [image] };
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } } as never);
      finish(send, id, "Here.");
    });
    const chat = mountAcpChat(host(), {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => agent.transport,
    });
    await chat.send("draw");
    await until(() => chat.shadowRoot.querySelector(".gallery img"));
    chat.shadowRoot.querySelector<HTMLButtonElement>(".gallery button")!.click();
    const dialog = chat.shadowRoot.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    dialog.querySelector("button")!.click();
    expect(dialog.open).toBe(false);
    chat.destroy();
  });

  test("notices, waiting messages and the activity stay as they are while an answer streams in", async () => {
    let send!: (m: object) => void;
    const chat = mountAcpChat(host(), {
      storage: null,
      modes: ["http"],
      defaultSettings: { httpUrl: "https://agent.example" },
      tools: [{ name: "t", handler: () => "" }],
      systemPrompt: "Be brief.",
      createTransport: () => {
        const [client, side] = createMemoryTransportPair();
        send = (m) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
        let prompts = 0;
        side.onMessage((raw) => {
          const { id, method } = raw as unknown as { id: number; method: string };
          const capabilities = { session: { prompt: { delivery: { queue: {} } } } };
          if (method === "initialize")
            send({ id, result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities } });
          if (method === "session/new") send({ id, result: { sessionId: "s" } });
          if (method === "session/prompt" && prompts++ === 0) send({ id, result: { messageId: "u1" } });
        });
        return client;
      },
    });
    const { shadowRoot: root } = chat;
    void chat.send("one");
    await until(() => chat.store?.getSnapshot().messages.length);
    void chat.send("two");
    const update = (text: string) => {
      const content = { type: "text", text };
      const chunk = { sessionUpdate: "agent_thought_chunk", messageId: "a", content };
      send({ method: "session/update", params: { sessionId: "s", update: chunk } });
    };
    update("Hm");
    await until(() => root.querySelector(".msg-assistant"));
    const nodes = () => [
      ...Array.from(root.querySelectorAll(".notice, .msg-pending, .activity > span:last-child"), (el) => el.firstChild),
      ...Array.from(root.querySelectorAll(".notice, .msg-pending")),
    ];
    const before = nodes();
    expect(before).toHaveLength(7);
    update("m, I see");
    await until(() => chat.store!.getSnapshot().messages.at(-1)!.thoughts === "Hmm, I see");
    nodes().forEach((node, i) => expect(node === before[i]).toBe(true));
    chat.destroy();
  });

  test("the focus stays with the options when one changes, and goes on after a permission", async () => {
    const [client, side] = createMemoryTransportPair();
    const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
    const values = ["m1", "m2", "m3"].map((value) => ({ value, name: value }));
    const configOptions = (currentValue: string) => [
      { configId: "model", name: "Model", type: "select", currentValue, options: values },
    ];
    const changes: { id: number; value: string }[] = [];
    side.onMessage((raw) => {
      const { id, method, params } = raw as unknown as { id: number; method: string; params: { value: string } };
      if (method === "initialize")
        send({ id, result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: { session: {} } } });
      if (method === "session/new") send({ id, result: { sessionId: "s", configOptions: configOptions("m1") } });
      if (method === "session/set_config_option") changes.push({ id, value: params.value });
    });
    const chat = mountAcpChat(host(), {
      storage: null,
      modes: ["http"],
      defaultSettings: { httpUrl: "https://agent.example" },
      createTransport: () => client,
    });
    const { shadowRoot: root } = chat;
    await chat.connect();
    const select = () => root.querySelector<HTMLSelectElement>(".options select")!;
    select().focus();
    const pick = (value: string) => {
      select().value = value;
      select().dispatchEvent(new Event("change"));
    };
    pick("m2");
    pick("m3");
    await until(() => changes.length === 2);
    expect([select().disabled, root.activeElement]).toEqual([false, select()]);
    // The answer to the first pick must not set the control back.
    for (const { id, value } of changes) {
      send({ id, result: { configOptions: configOptions(value) } });
      await new Promise((r) => setTimeout(r, 0));
      expect(select().value).toBe("m3");
    }
    await until(() => !root.querySelector("[aria-busy]"));
    expect(root.activeElement).toBe(select());

    for (const id of ["p1", "p2"]) {
      const options = [{ optionId: "y", name: "Allow", kind: "allow_once" }];
      send({ id, method: "session/request_permission", params: { sessionId: "s", title: id, options } });
    }
    const cards = () => Array.from(root.querySelectorAll<HTMLElement>(".permission"));
    const answer = () => {
      const button = cards()[0]!.querySelector("button")!;
      button.focus();
      button.click();
    };
    await until(() => cards().length === 2);
    answer();
    expect(root.activeElement).toBe(cards()[0]!);
    answer();
    expect(root.activeElement).toBe(root.querySelector("textarea"));
    chat.destroy();
  });

  test("the first line of the picked model's description is shown, and follows the pick", async () => {
    const [client, side] = createMemoryTransportPair();
    const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
    const model = (currentValue: string) => ({
      configId: "m",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: [
        { value: "a", name: "A", description: "1M context · <b>coding 60</b>\n\nA long text." },
        { value: "b", name: "B", description: "200K context" },
        { value: "c", name: "C" },
      ],
    });
    const mode = {
      configId: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "x",
      options: [
        { value: "x", name: "X", description: "Not a model" },
        { value: "y", name: "Y" },
      ],
    };
    side.onMessage((raw) => {
      const { id, method, params } = raw as unknown as { id: number; method: string; params: { value: string } };
      if (method === "initialize")
        send({ id, result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: { session: {} } } });
      if (method === "session/new") send({ id, result: { sessionId: "s", configOptions: [mode, model("a")] } });
      if (method === "session/set_config_option") send({ id, result: { configOptions: [mode, model(params.value)] } });
    });
    const chat = mountAcpChat(host(), {
      storage: null,
      modes: ["http"],
      defaultSettings: { httpUrl: "https://agent.example" },
      createTransport: () => client,
    });
    await chat.connect();
    const { shadowRoot: root } = chat;
    const facts = () => root.querySelector<HTMLElement>(".model-facts");
    const select = () => root.querySelector<HTMLSelectElement>('[data-option="m"]')!;
    expect(facts()?.textContent).toBe("1M context · <b>coding 60</b>");
    expect(facts()?.title).toContain("A long text.");
    expect(select().getAttribute("aria-describedby")).toBe(facts()!.id);
    for (const [value, text] of [
      ["b", "200K context"],
      ["c", undefined],
    ] as const) {
      select().value = value;
      select().dispatchEvent(new Event("change"));
      await until(() => facts()?.textContent === text);
    }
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

  test("resume() shows an earlier conversation without repeating its events, and goes on with it", async () => {
    const requests: { method: string; params?: Record<string, unknown> }[] = [];
    const makeTransport = () => {
      const [client, agent] = createMemoryTransportPair();
      agent.onMessage((msg) => {
        const { id, method, params } = msg as { id?: number; method?: string; params?: Record<string, unknown> };
        if (!method || id === undefined) return;
        requests.push({ method, params });
        const update = (u: Record<string, unknown>) =>
          void agent.send({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: params?.sessionId, update: u },
          } as JsonRpcMessage);
        const reply = (result: unknown) => void agent.send({ jsonrpc: "2.0", id, result } as JsonRpcMessage);
        const say = (n: number, text: string) => {
          update({ sessionUpdate: "agent_message_chunk", messageId: `a${n}`, content: { type: "text", text } });
          update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
        };
        if (method === "initialize")
          reply({
            protocolVersion: 2,
            info: { name: "mock", version: "1" },
            capabilities: { session: { resume: {} } },
          });
        else if (method === "session/new") reply({ sessionId: "fresh", configOptions: [] });
        else if (method === "session/resume") {
          if (params?.sessionId !== "old")
            return void agent.send({
              jsonrpc: "2.0",
              id,
              error: { code: -32002, message: "No such session" },
            } as JsonRpcMessage);
          // An embedded resource comes back as text, from Codex in one chunk, from Claude in two.
          const context = (uri: string) => `<context ref="${uri}">\nselected: door\n</context>`;
          for (const text of [
            "Paint the ",
            "door red",
            `page://a/The%20door\n${context("page://a/The%20door")}`,
            "page://b",
            `\n${context("page://b")}`,
          ])
            update({ sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text } });
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "t1",
            title: "paint",
            status: "completed",
            content: [],
          });
          say(1, "It is red.");
          reply({ configOptions: [] });
        } else if (method === "session/prompt") {
          update({ sessionUpdate: "user_message", messageId: `u${id}`, content: params?.prompt });
          reply({ messageId: `u${id}` });
          update({ sessionUpdate: "state_update", state: "running" });
          say(id, "Now blue.");
        }
      });
      return client;
    };
    const el = host();
    const events: string[] = [];
    for (const name of ["acp-connect", "acp-message", "acp-tool-call", "acp-tool-result", "acp-turn-end"])
      el.addEventListener(name, () => events.push(name));
    const chat = mountAcpChat(el, {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: makeTransport,
    });
    await chat.resume("old");
    expect(requests.find((r) => r.method === "session/resume")?.params).toMatchObject({
      sessionId: "old",
      replayFrom: { type: "start" },
    });
    const shown = () => chat.shadowRoot.querySelector(".messages")!.textContent!;
    expect(shown()).toContain("Paint the door red");
    expect(shown()).not.toContain("selected: door");
    expect(shown()).not.toContain("page://");
    expect([...chat.shadowRoot.querySelectorAll(".res-chip")].map((c) => c.textContent)).toEqual(["The door", "b"]);
    await until(() => shown().includes("It is red."));
    expect(events).toEqual(["acp-connect"]);

    // The same session goes on, and what happens now fires events again.
    await chat.send("Make it blue");
    expect(requests.filter((r) => r.method === "session/new")).toHaveLength(0);
    expect(requests.at(-1)?.params?.sessionId).toBe("old");
    expect(events).toEqual(["acp-connect", "acp-message", "acp-message", "acp-turn-end"]);

    // One the agent doesn't have any more: an empty chat that starts over.
    await expect(chat.resume("gone")).rejects.toThrow("No such session");
    expect(chat.store).toBeNull();
    expect(shown()).not.toContain("door red");
    await chat.send("Hello");
    expect(requests.at(-1)?.params?.sessionId).toBe("fresh");

    // Sent while it is resuming: to that session, or to a new one when there is none.
    const prompted = () => requests.filter((r) => r.method === "session/prompt").at(-1)!.params!;
    const back = chat.resume("old");
    await chat.send("Still there?");
    await back;
    expect(prompted().sessionId).toBe("old");
    expect(JSON.stringify(prompted().prompt)).toContain("Still there?");
    const lost = chat.resume("gone").catch((e: Error) => e.message);
    await chat.send("Anybody?");
    expect(await lost).toContain("No such session");
    expect(prompted().sessionId).toBe("fresh");
    expect(shown()).toContain("Anybody?");

    // Another conversation takes its place: the first one must not come back.
    const replaced = chat.resume("old").then(
      () => "resumed",
      () => "replaced",
    );
    chat.newSession();
    expect(await replaced).toBe("replaced");
    expect(shown()).not.toContain("door red");
    chat.destroy();
  });

  test("a tool card shows the images of the newest content", async () => {
    const image = (name: string) => ({
      type: "content",
      content: { type: "image", mimeType: "image/png", data: btoa(name) },
    });
    let step!: (u: object) => void;
    const agent = mockAgent({}, async (send) => {
      step = (u) =>
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s1", update: { toolCallId: "t1", title: "render", ...u } },
        });
      step({ sessionUpdate: "tool_call_update", status: "in_progress", content: ["kept", "draft"].map(image) });
    });
    const chat = mountAcpChat(host(), {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => agent.transport,
    });
    const elements = () => Array.from(chat.shadowRoot.querySelectorAll<HTMLImageElement>(".tool .gallery img"));
    const shown = () => elements().map((i) => atob(i.src.split(",")[1]!));
    void chat.send("render it");
    await until(() => shown().length === 2);
    const [kept] = elements();
    step({ sessionUpdate: "tool_call_update", content: ["kept", "final"].map(image) });
    await until(() => shown().includes("final"));
    expect(shown()).toEqual(["kept", "final"]);
    step({ sessionUpdate: "tool_call_content_chunk", content: image("one more") });
    await until(() => shown().length === 3);
    expect(elements()[0]).toBe(kept!); // not loaded again
    step({ sessionUpdate: "tool_call_update", content: [image("only")] });
    await until(() => shown().length === 1);
    expect(shown()).toEqual(["only"]);
    chat.destroy();
  });

  test("a replay is rendered once, however long it is", async () => {
    const reads = async (turns: number) => {
      const [client, agent] = createMemoryTransportPair();
      const send = (m: object) => void agent.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
      const update = (u: object) => send({ method: "session/update", params: { sessionId: "s", update: u } });
      agent.onMessage((msg) => {
        const { id, method } = msg as { id?: number; method?: string };
        if (method === "session/resume")
          for (let n = 0; n < turns; n++) {
            const content = (text: string) => ({ content: [{ type: "text", text }] });
            update({ sessionUpdate: "user_message", messageId: `u${n}`, ...content(`question ${n}`) });
            update({ sessionUpdate: "agent_message", messageId: `a${n}`, ...content(`answer ${n}`) });
            update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
          }
        const result = { protocolVersion: 2, info: { name: "m", version: "1" }, capabilities: {} };
        if (id !== undefined) send({ id, result });
      });
      const chat = mountAcpChat(host(), {
        storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://a.example" }) }),
        createTransport: () => client,
      });
      // Each render reads the height of the whole conversation.
      let count = 0;
      const scroller = chat.shadowRoot.querySelector(".messages")!;
      Object.defineProperty(scroller, "scrollHeight", { get: () => (count++, 0) });
      await chat.resume("s");
      expect(chat.shadowRoot.querySelectorAll(".msg-assistant")).toHaveLength(turns);
      expect(chat.shadowRoot.querySelector(".msg-assistant:last-child")!.textContent).toContain(`answer ${turns - 1}`);
      chat.destroy();
      return count;
    };
    expect(await reads(20)).toBe(await reads(1));
  });

  test("what comes right behind the replay is drawn, however soon it comes", async () => {
    // The answer to `session/resume` passes through several promises: hit each step in between.
    for (let steps = 0; steps < 20; steps++) {
      const [client, agent] = createMemoryTransportPair();
      const send = (m: object) => void agent.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
      const update = (u: object) => send({ method: "session/update", params: { sessionId: "s", update: u } });
      let sent = false;
      agent.onMessage(async (msg) => {
        const { id, method } = msg as { id?: number; method?: string };
        const content = { type: "text", text: "live answer" };
        if (method === "session/resume") {
          update({ sessionUpdate: "user_message", messageId: "u", content: [{ type: "text", text: "question" }] });
          update({ sessionUpdate: "state_update", state: "running" });
        }
        const result = { protocolVersion: 2, info: { name: "m", version: "1" }, capabilities: {} };
        if (id !== undefined) send({ id, result });
        if (method !== "session/resume") return;
        for (let n = 0; n < steps; n++) await null;
        update({ sessionUpdate: "agent_message_chunk", messageId: "a", content });
        sent = true;
      });
      const chat = mountAcpChat(host(), {
        storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://a.example" }) }),
        createTransport: () => client,
      });
      await chat.resume("s");
      await until(() => sent && chat.store!.getSnapshot().messages.length === 2);
      await new Promise((r) => setTimeout(r, 0));
      expect([steps, chat.shadowRoot.querySelector(".msg-assistant")?.textContent]).toEqual([
        steps,
        expect.stringContaining("live answer"),
      ]);
      chat.destroy();
    }
  });

  test("a replayed message keeps what the person wrote about its resources", async () => {
    const context = (uri: string) => `<context ref="${uri}">\nx\n</context>`;
    const replay = async (chunks: string[]) => {
      const [client, agent] = createMemoryTransportPair();
      agent.onMessage((msg) => {
        const { id, method } = msg as { id?: number; method?: string };
        if (method === "session/resume")
          for (const text of chunks)
            void agent.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s",
                update: { sessionUpdate: "user_message_chunk", messageId: "u", content: { type: "text", text } },
              },
            } as JsonRpcMessage);
        if (id !== undefined)
          void agent.send({
            jsonrpc: "2.0",
            id,
            result: { protocolVersion: 2, info: { name: "m", version: "1" }, capabilities: {} },
          } as JsonRpcMessage);
      });
      const store = new AcpSessionStore({ createTransport: () => client });
      await store.resume("s");
      const [message] = store.getSnapshot().messages;
      store.dispose();
      return [message!.text, (message!.resources ?? []).map((r) => r.uri)];
    };
    expect(await replay(["See p://a", `p://a\n${context("p://a")}`])).toEqual(["See p://a", ["p://a"]]);
    expect(await replay(["See", "p://a\n", context("p://a")])).toEqual(["See", ["p://a"]]);
    // Typed by a person, or two in one: nothing is thrown away.
    expect(await replay(["What is ", context("this")])).toEqual([`What is ${context("this")}`, []]);
    const two = `p://a\n${context("p://a")}\nand\np://b\n${context("p://b")}`;
    expect(await replay([two])).toEqual([two, []]);
  });

  describe("a permission request shows all of what it allows", () => {
    const V1 = { protocolVersion: 1, agentInfo: { name: "old", version: "1" }, agentCapabilities: {} };

    /** Sends `updates`, then the request, and gives the card (or, with a handler, what it got). */
    async function requestWith(request: object, updates: object[] = [], init?: object) {
      const agent = (): AcpTransport =>
        mockAgent(
          {},
          async (send, id, ask) => {
            for (const update of updates)
              send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } });
            await ask(request);
            finish(send, id, "ok");
          },
          init,
        ).transport;
      const storage = memoryStorage({
        "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }),
      });
      const chat = mountAcpChat(host(), { storage, createTransport: agent });
      void chat.send("go");
      await until(() => chat.shadowRoot.querySelector(".permission"));
      const card = chat.shadowRoot.querySelector<HTMLElement>(".permission")!;
      assertInert(card);

      let params!: RequestPermissionRequest;
      const custom = mountAcpChat(host(), {
        storage,
        createTransport: agent,
        onPermissionRequest: async (p) => {
          params = p;
          return { outcome: { outcome: "cancelled" } };
        },
      });
      await custom.send("go");
      const toolCall = params.subject?.type === "tool_call" ? params.subject.toolCall : undefined;
      chat.destroy();
      custom.destroy();
      return { card, toolCall };
    }
    const lines = (card: HTMLElement) =>
      Array.from(card.querySelectorAll(".diff-line")).map((l) => [l.className.split(" ")[1], l.textContent]);

    test("a long input, up to its end", async () => {
      const command = `npm test\n${"# install the dependencies, then run the tests\n".repeat(200)}echo the end`;
      const { card } = await requestWith({
        title: "Run command?",
        subject: { type: "tool_call", toolCall: { toolCallId: "t1", title: "npm test", rawInput: { command } } },
      });
      const text = JSON.stringify({ command }, null, 2);
      expect(text.length).toBeGreaterThan(8000);
      expect(card.querySelector("pre")!.textContent).toBe(text);
      expect(card.querySelector(".permission-text")!.textContent).toBe("npm test");
    });

    test("a tool call the request only names, with the patch sent before", async () => {
      const text =
        "diff --git /w/run.sh /w/run.sh\nold mode 100644\nnew mode 100755\n--- /w/run.sh\n+++ /w/run.sh\n@@ -1 +1,2 @@\n a\n+echo new\n";
      const diff = {
        type: "diff",
        changes: [
          { operation: "modify", path: "/w/run.sh" },
          { operation: "delete", path: "/w/old.sh" },
        ],
        patch: { format: "git_patch", text },
      };
      const { card, toolCall } = await requestWith(
        {
          title: "Make edits?",
          subject: { type: "tool_call", toolCall: { toolCallId: "t1", kind: "edit", status: "pending" } },
        },
        [
          { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "Edit files", kind: "edit", content: [diff] },
          { sessionUpdate: "tool_call_update", toolCallId: "t1", rawInput: { reason: "tidy" } },
          { sessionUpdate: "tool_call_update", toolCallId: "t2", title: "Another", status: "in_progress" },
        ],
      );
      expect(lines(card)).toEqual([
        ["note", "\\ old mode 100644"],
        ["note", "\\ new mode 100755"],
        ["hunk", "@@ -1 +1,2 @@"],
        ["ctx", " a"],
        ["add", "+echo new"],
      ]);
      expect(Array.from(card.querySelectorAll(".diff-files li")).map((li) => li.textContent)).toEqual([
        "M/w/run.sh",
        "D/w/old.sh(the agent sent no lines)",
      ]);
      expect(card.querySelector("pre")!.textContent).toContain('"reason": "tidy"');
      expect(toolCall).toEqual({
        toolCallId: "t1",
        title: "Edit files",
        kind: "edit",
        status: "pending",
        rawInput: { reason: "tidy" },
        content: [diff],
      } as never);
    });

    test("a long patch is neither folded nor shortened", async () => {
      const added = Array.from({ length: 2000 }, (_, i) => `+line ${i}`);
      const text = `diff --git /w/a /w/a\n--- /dev/null\n+++ /w/a\n@@ -0,0 +1,2000 @@\n${added.join("\n")}\n`;
      const content = [
        { type: "diff", changes: [{ operation: "add", path: "/w/a" }], patch: { format: "git_patch", text } },
      ];
      const { card } = await requestWith({ subject: { type: "tool_call", toolCall: { toolCallId: "t1", content } } });
      expect(card.querySelector<HTMLDetailsElement>(".diff-file")!.open).toBe(true);
      expect(lines(card).slice(1)).toEqual(added.map((l) => ["add", l]));
    });

    test("an ACP v1 edit: the lines that change", async () => {
      const before = Array.from({ length: 30 }, (_, i) => `line ${i}`);
      const oldText = before.join("\n");
      const newText = before.map((l) => (l === "line 10" ? "changed\nand added" : l)).join("\n");
      const { card, toolCall } = await requestWith(
        { title: undefined, toolCall: { toolCallId: "t1", title: "Write a.txt", kind: "edit" }, subject: undefined },
        [
          {
            sessionUpdate: "tool_call",
            toolCallId: "t1",
            title: "Write a.txt",
            status: "pending",
            content: [{ type: "diff", path: "/w/a.txt", oldText, newText }],
          },
        ],
        V1,
      );
      expect(lines(card)).toEqual([
        ["note", "\\ 7 unchanged lines"],
        ["ctx", " line 7"],
        ["ctx", " line 8"],
        ["ctx", " line 9"],
        ["del", "-line 10"],
        ["add", "+changed"],
        ["add", "+and added"],
        ["ctx", " line 11"],
        ["ctx", " line 12"],
        ["ctx", " line 13"],
        ["note", "\\ 16 unchanged lines"],
      ]);
      expect(toolCall?.content).toEqual([
        { type: "diff", changes: [{ operation: "modify", path: "/w/a.txt" }], oldText, newText },
      ]);
    });

    test("invisible and direction-changing characters", async () => {
      const { card } = await requestWith({
        title: "npm\u200b test \u202e",
        subject: {
          type: "command",
          command: "a\u2066b\u2069\tc\rd \u00e9 \u{1f468}\u200d\u{1f469} \u26a0\ufe0f",
          cwd: "/w",
        },
      });
      expect(card.querySelector(".permission-title")!.textContent).toBe("The agent wants to: npmU+200B test U+202E");
      expect(card.querySelector("pre")!.textContent).toBe(
        "$ aU+2066bU+2069\tcU+000Dd \u00e9 \u{1f468}\u200d\u{1f469} \u26a0\ufe0f\n(in /w)",
      );
      expect(card.querySelectorAll("pre .hidden-char").length).toBe(3);
    });

    test("a request without details, and a kind this chat does not know", async () => {
      const bare = await requestWith({ subject: { type: "tool_call", toolCall: { toolCallId: "t9" } } });
      expect(bare.card.textContent).toContain("The agent sent no details.");
      const other = await requestWith({ subject: { type: "_reboot", host: "nas" } });
      expect(other.card.querySelector("pre")!.textContent).toContain('"host": "nas"');
    });
  });

  test("tool cards say when they shorten a text and show all on request; rawOutput shows without content", async () => {
    let more!: () => void;
    const agent = mockAgent({}, async (send, id) => {
      const update = (u: object) =>
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } });
      const text = `${"ok\n".repeat(2000)}FAILED: one test`;
      const content = [{ type: "content", content: { type: "text", text } }];
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "in_progress",
        rawInput: { a: 1 },
        content,
      });
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "t2",
        status: "completed",
        rawOutput: { structuredContent: { issues: ["ACP-1"] } },
      });
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "t3",
        status: "completed",
        rawOutput: { text: "same" },
        content: [{ type: "content", content: { type: "text", text: "same" } }],
      });
      more = () => {
        update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" });
        finish(send, id, "done");
      };
    });
    const chat = mountAcpChat(host(), {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => agent.transport,
    });
    const sending = chat.send("test it");
    const bodies = () => Array.from(chat.shadowRoot.querySelectorAll(".tool-body"));
    await until(() => bodies().length === 3);
    const texts = (i: number) => Array.from(bodies()[i]!.querySelectorAll("pre")).map((p) => p.textContent);
    expect(texts(0).map((t) => t.length)).toEqual([JSON.stringify({ a: 1 }, null, 2).length, 2000, 2000]);
    expect(texts(0)[2]).toEndWith("FAILED: one test");
    expect(bodies()[0]!.textContent).toContain("2,016 characters not shown");
    expect(texts(1)[0]).toContain('"ACP-1"');
    expect(texts(2)).toEqual(["same"]);

    bodies()[0]!.querySelector("button")!.click();
    expect(texts(0)[1]).toBe(`${"ok\n".repeat(2000)}FAILED: one test`);
    more();
    await sending;
    expect(texts(0).map((t) => t.length)).toEqual([JSON.stringify({ a: 1 }, null, 2).length, 6016]);
    chat.destroy();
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
    expect((agent.seenNew[0]!.mcpServers as { type: string; name: string }[]).map((s) => [s.type, s.name])).toEqual([
      ["acp", "page"],
    ]);
    chat.destroy();
  });

  test("after a lost connection the chat goes on, and says when the agent starts over", async () => {
    let drop!: () => void;
    let sessions = 0;
    const connected: (string | null)[] = [];
    const el = host();
    el.addEventListener("acp-connect", (e) => connected.push((e as CustomEvent).detail.snapshot.sessionId));
    const chat = mountAcpChat(el, {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) }),
      createTransport: () => {
        const [client, agent] = createMemoryTransportPair();
        const send = (m: object) => void agent.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
        agent.onMessage((msg) => {
          const { id, method, params } = msg as { id?: number; method?: string; params?: { sessionId?: string } };
          const { sessionId } = params ?? {};
          if (method === "initialize")
            send({ id, result: { protocolVersion: 2, info: { name: "mock", version: "1" }, capabilities: {} } });
          if (method === "session/new") send({ id, result: { sessionId: `s${++sessions}` } });
          if (method === "session/resume") send({ id, error: { code: -32002, message: "No such session" } });
          if (method !== "session/prompt") return;
          send({ id, result: { messageId: `${sessionId}-${id}` } });
          const update = { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" };
          send({ method: "session/update", params: { sessionId, update } });
        });
        drop = () => agent.close();
        return client;
      },
    });
    const root = chat.shadowRoot;
    await chat.send("one");
    drop();
    expect(root.querySelector('[role="alert"]')!.textContent).toContain("closed");
    expect(root.querySelector(".notice")).toBeNull();
    await chat.send("two");
    expect(root.querySelector('[role="alert"]')!.textContent).toBe("");
    expect(root.querySelector(".notice")!.textContent).toContain("doesn't know the messages before");
    expect(connected).toEqual(["s1", "s2"]);
    expect(Array.from(root.querySelectorAll(".msg-user")).map((m) => m.textContent)).toEqual(["one", "two"]);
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

  test("destroy() or newSession() during async send() or connect() does not leak a live store or send stale prompts", async () => {
    const makeAgent = (onPrompt: (text: string) => void) => {
      const [client, agent] = createMemoryTransportPair();
      agent.onMessage((m) => {
        if (!("id" in m) || !("method" in m)) return;
        if (m.method === "initialize") {
          void agent.send({
            jsonrpc: "2.0",
            id: m.id,
            result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: { session: {} } },
          });
        } else if (m.method === "session/new") {
          void agent.send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } });
        } else if (m.method === "session/prompt") {
          const blocks = (m.params as { prompt?: { type: string; text?: string }[] })?.prompt ?? [];
          onPrompt(blocks.map((b) => b.text ?? "").join("\n"));
          void agent.send({ jsonrpc: "2.0", id: m.id, result: { messageId: "m1" } });
          void agent.send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "s1",
              update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
            },
          });
        }
      });
      return client;
    };

    // 1. destroy() while getContext() is pending must not create a transport/store or send the prompt.
    let transportsCreated = 0;
    const promptsSent: string[] = [];
    let resolveCtx!: (v: string) => void;
    const chat1 = mountAcpChat(host(), {
      defaultSettings: { mode: "bridge" },
      storage: null,
      getContext: () =>
        new Promise<string>((r) => {
          resolveCtx = r;
        }),
      createTransport: () => {
        transportsCreated++;
        return makeAgent((t) => promptsSent.push(t));
      },
    });
    const sendP1 = chat1.send("hello");
    chat1.destroy();
    resolveCtx("some context");
    await sendP1;
    expect(transportsCreated).toBe(0);
    expect(promptsSent).toEqual([]);
    expect(chat1.store).toBeNull();

    // 2. connect() after destroy() must not create a store.
    await chat1.connect();
    expect(transportsCreated).toBe(0);
    expect(chat1.store).toBeNull();

    // 3. destroy() while connect() awaits resuming or prepare() must not leak a store.
    let prepareEntered!: () => void;
    const prepared = new Promise<void>((r) => {
      prepareEntered = r;
    });
    let resolvePrepare!: () => void;
    const chat2 = mountAcpChat(host(), {
      defaultSettings: { mode: "bridge" },
      storage: null,
      prepare: () => {
        prepareEntered();
        return new Promise<void>((r) => {
          resolvePrepare = r;
        });
      },
      createTransport: () => {
        transportsCreated++;
        return makeAgent((t) => promptsSent.push(t));
      },
    });
    const connectP = chat2.connect();
    await prepared;
    chat2.destroy();
    resolvePrepare();
    await connectP;
    expect(transportsCreated).toBe(0);
    expect(chat2.store).toBeNull();

    // 4. newSession() while getContext() is pending must not send the old message into the new session.
    let resolveCtx3!: (v: string) => void;
    let firstCtx = true;
    const chat3 = mountAcpChat(host(), {
      defaultSettings: { mode: "bridge" },
      storage: null,
      getContext: () => {
        if (firstCtx) {
          firstCtx = false;
          return new Promise<string>((r) => {
            resolveCtx3 = r;
          });
        }
        return "fresh";
      },
      createTransport: () => makeAgent((t) => promptsSent.push(t)),
    });
    const staleSend = chat3.send("from old session");
    chat3.newSession();
    resolveCtx3("stale context");
    await staleSend;
    expect(promptsSent).toEqual([]);
    await chat3.send("from new session");
    expect(promptsSent).toEqual(["from new session\nfresh"]);
    chat3.destroy();
  });
});

describe("code highlighting (@pierre/highlights, optional)", () => {
  const codeAnswer = (lang: string, code: string) =>
    byokFetch([
      [{ choices: [{ delta: { content: "```" + lang + "\n" + code + "\n```\n" }, finish_reason: "stop" }] }, "[DONE]"],
    ]);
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
    const unknown = mountAcpChat(host(), {
      storage: keyStorage(),
      highlight: true,
      fetch: codeAnswer("brainfuck", "+++[>++<-]"),
    });
    await unknown.send("code");
    await until(() => code(unknown));
    await new Promise((r) => setTimeout(r, 100));
    expect(code(unknown)!.querySelector("span[style]")).toBeNull();
    expect(code(unknown)!.textContent).toBe("+++[>++<-]\n");
    unknown.destroy();

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let loads = 0;
    const failing = mountAcpChat(host(), {
      storage: keyStorage(),
      highlight: {
        langs: ["python"],
        load: async () => {
          loads++;
          throw new Error("offline");
        },
      },
      fetch: codeAnswer("py", "print('hi')"),
    });
    await failing.send("code");
    await until(() => code(failing));
    await new Promise((r) => setTimeout(r, 50));
    expect(loads).toBeGreaterThan(0);
    expect(code(failing)!.textContent).toBe("print('hi')\n");
    failing.destroy();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("acp-web/ui/highlight");
    warn.mockRestore();
  });

  test("concurrent loadLanguage() calls serialize rebuilds and a failing build does not poison later loads", async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const hl = createLazyHighlighter({
      langs: ["typescript", "json", "python"],
      load: async (path) => {
        if (path === "core") {
          return {
            async createHighlighter({ langs }: { langs: { name: string }[] }) {
              const names = new Set(langs.map((l) => l.name));
              if (names.has("python")) throw new Error("bad grammar");
              // First build ([typescript]) finishes slower than a second ([typescript, json])
              await sleep(names.size === 1 ? 40 : 5);
              return {
                codeToHtml(code: string, opts: { lang: string }) {
                  if (!names.has(opts.lang)) throw new Error(`Unknown lang ${opts.lang}`);
                  return new TextEncoder().encode(`<pre><code><span>${opts.lang}:${code}</span></code></pre>`);
                },
                codeToTokens() {
                  return { tokens: [] };
                },
              };
            },
          };
        }
        if (path.startsWith("themes/")) return { default: { name: path } };
        if (path === "langs/typescript") return { default: { name: "typescript" } };
        if (path === "langs/json") {
          await sleep(10);
          return { default: { name: "json" } };
        }
        if (path === "langs/python") return { default: { name: "python" } };
        throw new Error(`missing ${path}`);
      },
    });

    hl.want("typescript");
    hl.want("python"); // fails inside createHighlighter(); must not break json
    hl.want("json");
    await until(() => hl.want("typescript") && hl.want("json"));
    expect(hl.html("const x = 1", "typescript")).toBe("<span>typescript:const x = 1</span>");
    expect(hl.html("{}", "json")).toBe("<span>json:{}</span>");
    expect(hl.want("python")).toBe(false);
  });

  test("the loader for bundled apps has the default themes and languages", async () => {
    for (const lang of ui.DEFAULT_HIGHLIGHT_LANGS) {
      const { default: language } = (await loadHighlights(`langs/${lang}`)) as { default: { name: string } };
      expect(language.name).toBe(lang);
    }
    for (const theme of ["pierre-light", "pierre-dark"])
      expect(await loadHighlights(`themes/${theme}`)).toMatchObject({ default: { id: theme } });
    await expect(loadHighlights("langs/toml")).rejects.toThrow("import it yourself");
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
          { operation: "move", oldPath: "old.md", path: "README.md" },
          { operation: "add", path: "logo.png", fileType: "binary" },
        ],
        patch: { format: "git_patch", text: patch },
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
    expect(first.querySelector(".diff-line.add .diff-code")!.textContent).toBe(
      "const b = '<script>alert(2)</script>';",
    );
    expect((first as HTMLDetailsElement).open).toBe(true);
  });

  test("ACP v2 patches: absolute paths without a/ and b/, moves, copies, quoted paths", () => {
    const view = (changes: object[], text?: string) => {
      const el = document.createElement("div");
      renderDiffView({ type: "diff", changes, ...(text ? { patch: { format: "git_patch", text } } : {}) } as never, el);
      return {
        files: Array.from(el.querySelectorAll(".diff-files li")).map((li) => li.textContent),
        patch: Array.from(el.querySelectorAll(".diff-file")).map((d) => [
          d.querySelector(".diff-path")!.textContent,
          ...Array.from(d.querySelectorAll(".diff-line")).map((l) => l.textContent),
        ]),
      };
    };
    // What codex-acp sends for an edit (from its snapshot tests), here for two files.
    const edit = (path: string) =>
      `diff --git ${path} ${path}\n--- ${path}\n+++ ${path}\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n`;
    const lines = ["@@ -1,3 +1,3 @@", " one", "-two", "+TWO", " three"];
    expect(
      view(
        [
          { operation: "modify", path: "/workspace/edit.ts" },
          { operation: "modify", path: "/workspace/my file.ts" },
        ],
        edit("/workspace/edit.ts") + edit("/workspace/my file.ts"),
      ),
    ).toEqual({
      files: ["M/workspace/edit.ts", "M/workspace/my file.ts"],
      patch: [
        ["/workspace/edit.ts", ...lines],
        ["/workspace/my file.ts", ...lines],
      ],
    });
    expect(
      view(
        [
          { operation: "move", oldPath: "/w/old name.ts", path: "/w/new name.ts" },
          { operation: "copy", oldPath: "/w/a.ts", path: "/w/b.ts" },
        ],
        "diff --git /w/old name.ts /w/new name.ts\nsimilarity index 80%\nrename from /w/old name.ts\nrename to /w/new name.ts\n@@ -1 +1 @@\n-a\n+b\n",
      ),
    ).toEqual({
      files: ["R/w/old name.ts → /w/new name.ts", "C/w/a.ts → /w/b.ts"],
      patch: [["/w/new name.ts", "@@ -1 +1 @@", "-a", "+b"]],
    });
    expect(
      view(
        [{ operation: "add", path: '/w/"ü".txt' }],
        'diff --git "/w/\\"\\303\\274\\".txt" "/w/\\"\\303\\274\\".txt"\nnew file mode 100644\n--- /dev/null\n+++ "/w/\\"\\303\\274\\".txt"\n@@ -0,0 +1 @@\n+x\n',
      ).patch,
    ).toEqual([['/w/"ü".txt', "@@ -0,0 +1 @@", "+x"]]);
  });

  test("ACP v1 old/new text, and long patches start folded", () => {
    const el = document.createElement("div");
    renderDiffView({ type: "diff", path: "a.txt", oldText: "same\n<b>old</b>", newText: "same\nnew" }, el);
    expect(el.querySelector(".diff-path")!.textContent).toBe("a.txt");
    expect(Array.from(el.querySelectorAll(".diff-line")).map((l) => l.textContent)).toEqual([
      " same",
      "-<b>old</b>",
      "+new",
    ]);
    expect(el.querySelector("b")).toBeNull();
    const long = document.createElement("div");
    const lines = Array.from({ length: 200 }, (_, i) => `+line ${i}`);
    renderDiffView(
      {
        type: "diff",
        changes: [],
        patch: { format: "git_patch", text: `--- /dev/null\n+++ b/x.txt\n@@ -0,0 +1,200 @@\n${lines.join("\n")}` },
      },
      long,
    );
    expect((long.querySelector(".diff-file") as HTMLDetailsElement).open).toBe(false);
    // Wrong hunk counts: the next file header still starts a new file.
    const wrong = document.createElement("div");
    renderDiffView(
      {
        type: "diff",
        changes: [],
        patch: {
          format: "git_patch",
          text: "diff --git a/a b/a\n@@ -1,9 +1,9 @@\n-a\n+b\ndiff --git a/c b/c\n@@ -1 +1 @@\n-c\n+d",
        },
      },
      wrong,
    );
    expect(Array.from(wrong.querySelectorAll(".diff-file .diff-path")).map((p) => p.textContent)).toEqual(["a", "c"]);
    expect(long.querySelectorAll(".diff-line.add").length).toBe(200);
  });

  test("diff content of a tool call shows in its card; renderDiff replaces the view", async () => {
    const diff = {
      type: "diff",
      changes: [{ operation: "modify", path: "a.ts" }],
      patch: { format: "git_patch", text: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b" },
    };
    const [client, agent] = createMemoryTransportPair();
    agent.onMessage((msg) => {
      if (!("method" in msg) || !("id" in msg)) return;
      const send = (m: JsonRpcMessage) => void agent.send(m);
      const update = (u: unknown) =>
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } });
      if (msg.method === "initialize")
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: 2, info: { name: "m", version: "1" }, capabilities: {} },
        });
      else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
      else if (msg.method === "session/prompt") {
        send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "u1" } });
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          title: "Edit a.ts",
          kind: "edit",
          status: "completed",
          content: [diff],
        });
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
      if (msg.method === "initialize")
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: 2, info: { name: "m", version: "1" }, capabilities: {} },
        });
      else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
      else if (msg.method === "session/prompt") {
        send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "u1" } });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "s1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "t1",
              title: "Edit",
              status: "completed",
              content: [diff],
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s1", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } },
        });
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

describe("prompts and resources", () => {
  const { fillPromptTemplate, renderPagePrompt, createPageToolServer } = ui;
  const httpStorage = () =>
    memoryStorage({ "acp-web:chat:v1": JSON.stringify({ mode: "http", httpUrl: "https://agent.example" }) });

  /** A mock ACP v2 agent that records each prompt and answers "ok"; may announce slash commands. */
  function promptAgent(caps: Record<string, unknown>, commands?: Record<string, unknown>[]) {
    const [client, agent] = createMemoryTransportPair();
    const prompts: Record<string, unknown>[][] = [];
    const send = (m: JsonRpcMessage) => void agent.send(m);
    const update = (u: Record<string, unknown>) =>
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } });
    agent.onMessage((msg) => {
      if (!("method" in msg) || !("id" in msg)) return;
      if (msg.method === "initialize") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: "mock", title: "Mock Agent", version: "1" },
            capabilities: { session: caps },
          },
        });
      } else if (msg.method === "session/new") {
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
        if (commands)
          setTimeout(() => update({ sessionUpdate: "available_commands_update", availableCommands: commands }), 0);
      } else if (msg.method === "session/resume" && (msg.params as { sessionId: string }).sessionId !== "hanging") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "unknown session" } });
      } else if (msg.method === "session/prompt") {
        const prompt = (msg.params as { prompt: Record<string, unknown>[] }).prompt;
        prompts.push(prompt);
        update({ sessionUpdate: "user_message", messageId: `u${prompts.length}`, content: prompt });
        update({
          sessionUpdate: "agent_message_chunk",
          messageId: `a${prompts.length}`,
          content: { type: "text", text: "ok" },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { messageId: `u${prompts.length}` } });
        update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
      }
    });
    return { transport: client, prompts };
  }

  const menuItems = (chat: { shadowRoot: ShadowRoot }) =>
    Array.from(chat.shadowRoot.querySelectorAll(".menu:not([hidden]) .menu-item")).map(
      (el) => el.querySelector(".menu-name")!.textContent,
    );
  /** Types `text` (caret at the end, or at `caret`) as an input event would. */
  const type = (chat: { shadowRoot: ShadowRoot }, text: string, caret = text.length) => {
    const input = composerInput(chat);
    input.focus();
    input.value = text;
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const key = (chat: { shadowRoot: ShadowRoot }, k: string, target: Element = composerInput(chat)) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

  describe("a message on its way", () => {
    const tool = { name: "t", description: "d", inputSchema: { type: "object" }, handler: () => "x" };
    /** A chat whose `getContext` and whose /slow prompt wait for `release()`. */
    function slowChat() {
      let release!: () => void;
      const released = new Promise<void>((r) => {
        release = r;
      });
      const sent: string[] = [];
      const chat = mountAcpChat(host(), {
        storage: httpStorage(),
        prompts: [{ name: "slow", template: () => released.then(() => "filled in") }],
        getContext: () => released.then(() => "ctx"),
        createTransport: () => {
          const agent = promptAgent({});
          const push = agent.prompts.push.bind(agent.prompts);
          agent.prompts.push = (...p) => {
            sent.push(...p.map((blocks) => blocks.map((b) => b.text).join("|")));
            return push(...p);
          };
          return agent.transport;
        },
      });
      return { chat, sent, release };
    }

    test("goes to the new store when a tool, a setting or fetch changes meanwhile", async () => {
      const resets: ((chat: AcpChat) => void)[] = [
        (chat) => void chat.addTool(tool),
        (chat) => chat.updateSettings({ httpUrl: "https://other.example" }),
        (chat) => chat.setFetch(undefined),
      ];
      for (const reset of resets) {
        const { chat, sent, release } = slowChat();
        await chat.connect();
        const before = chat.store;
        const sending = chat.send("hello");
        reset(chat);
        expect(chat.store).not.toBe(before);
        release();
        await sending;
        expect(sent).toEqual(["hello|ctx"]);
        chat.destroy();
      }
    });

    test("typed or from a page prompt survives a new tool, and is not put back", async () => {
      for (const [typed, expected] of [
        ["hello", "hello|ctx"],
        ["/slow", "filled in|ctx"],
      ] as const) {
        const { chat, sent, release } = slowChat();
        await chat.connect();
        type(chat, typed);
        chat.shadowRoot.querySelector<HTMLFormElement>("form.composer")!.requestSubmit();
        chat.addTool(tool);
        release();
        await until(() => sent.length > 0);
        expect(sent).toEqual([expected]);
        expect(composerInput(chat).value).toBe("");
        chat.destroy();
      }
    });

    test("goes to a new session when the resume() it waits for fails first", async () => {
      const { chat, sent, release } = slowChat();
      const resumed = chat.resume("stale");
      const sending = chat.send("hello");
      await expect(resumed).rejects.toThrow("unknown session");
      release();
      await sending;
      expect(sent).toEqual(["hello|ctx"]);
      chat.destroy();
    });

    /** A chat whose first `prepare()` and first connection wait for `release()`, as asked for. */
    function gatedChat(wait: "prepare" | "connect" | "nothing", options: AcpChatOptions = {}) {
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const agents: ReturnType<typeof promptAgent>[] = [];
      let prepares = 0;
      const chat = mountAcpChat(host(), {
        storage: httpStorage(),
        prepare: () => (wait === "prepare" && prepares++ === 0 ? gate : undefined),
        createTransport: () => {
          const agent = promptAgent({ prompt: { embeddedContext: {} } });
          agents.push(agent);
          return wait === "connect" && agents.length === 1 ? { ...agent.transport, ready: gate } : agent.transport;
        },
        ...options,
      });
      const sent = () => agents.flatMap((a) => a.prompts.map((blocks) => blocks[0]!.text));
      const submit = (text: string) => {
        type(chat, text);
        chat.shadowRoot.querySelector<HTMLFormElement>("form.composer")!.requestSubmit();
      };
      /** Nothing is left over in the UI of a message that is through. */
      const expectIdle = () => {
        expect(chat.shadowRoot.querySelector<HTMLElement>(".activity")!.hidden).toBe(true);
        type(chat, "next");
        expect(chat.shadowRoot.querySelector<HTMLButtonElement>("form.composer button[type=submit]")!.disabled).toBe(
          false,
        );
      };
      return { chat, agents, sent, submit, release, expectIdle };
    }
    const settle = () => new Promise((r) => setTimeout(r, 20));
    const resets: ((chat: AcpChat) => void)[] = [
      (chat) => void chat.addTool(tool),
      (chat) => chat.updateSettings({ httpUrl: "https://other.example" }),
      (chat) => chat.setFetch(undefined),
    ];

    test("survives a reset during a running resume()", async () => {
      for (const reset of resets) {
        for (const first of ["send", "reset"]) {
          const { chat, sent, expectIdle } = gatedChat("nothing");
          const resumed = chat.resume("hanging").catch(() => "rejected");
          await until(() => chat.store);
          if (first === "send") {
            void chat.send("hello");
            await settle();
            reset(chat);
          } else {
            reset(chat);
            void chat.send("hello");
          }
          // A tool doesn't reset the store under a message that is shown already.
          if (first === "send" && reset === resets[0]) chat.setFetch(undefined);
          expect(await resumed).toBe("rejected");
          await until(() => sent().length > 0);
          await settle();
          expect(sent()).toEqual(["hello"]);
          expect(composerInput(chat).value).toBe("");
          expectIdle();
          chat.destroy();
        }
      }
    });

    test("does not wait for a resume() whose conversation is ended", async () => {
      const { chat, sent, expectIdle } = gatedChat("nothing");
      const resumed = chat.resume("hanging").catch(() => "rejected");
      await until(() => chat.store);
      chat.newSession();
      await chat.send("hello");
      expect(await resumed).toBe("rejected");
      expect(sent()).toEqual(["hello"]);
      expectIdle();
      chat.destroy();
    });

    test("survives a reset during prepare() or while the store connects, and is sent once", async () => {
      for (const wait of ["prepare", "connect"] as const) {
        for (const reset of resets) {
          for (const attach of [false, true]) {
            for (const warm of [false, true]) {
              const { chat, sent, release, expectIdle } = gatedChat(wait, {
                resources: [{ uri: "page://notes", name: "notes", read: () => "text" }],
              });
              if (warm) void chat.connect().catch(() => {}); // the reset ends this one
              if (attach) {
                type(chat, "@notes");
                key(chat, "Enter");
              }
              void chat.send("hello");
              await settle();
              expect(sent()).toEqual([]);
              reset(chat);
              release();
              await until(() => sent().length > 0);
              await settle();
              expect(sent()).toEqual(["hello"]);
              expect(composerInput(chat).value).toBe("");
              expectIdle();
              chat.destroy();
            }
          }
        }
      }
    });

    test("is withdrawn when the conversation is ended during prepare(), the connect or a resume()", async () => {
      for (const wait of ["prepare", "connect", "nothing"] as const) {
        const { chat, sent, release, expectIdle } = gatedChat(wait);
        if (wait === "nothing") void chat.resume("hanging").catch(() => {});
        void chat.send("hello");
        await settle();
        chat.newSession();
        release();
        await settle();
        expect(sent()).toEqual([]);
        expect(composerInput(chat).value).toBe("");
        expectIdle();
        chat.destroy();
      }
    });

    test("that the agent has not answered yet keeps its session when a tool is added", async () => {
      const [client, agent] = createMemoryTransportPair();
      let prompted = false;
      agent.onMessage((msg) => {
        if (!("method" in msg) || !("id" in msg)) return;
        if (msg.method === "session/prompt") prompted = true;
        else {
          const result =
            msg.method === "initialize"
              ? { protocolVersion: 2, info: { name: "mock", version: "1" }, capabilities: { session: {} } }
              : { sessionId: "s1" };
          void agent.send({ jsonrpc: "2.0", id: msg.id, result });
        }
      });
      const { chat } = gatedChat("nothing", { createTransport: () => client });
      void chat.send("hello");
      await until(() => prompted);
      const before = chat.store;
      chat.addTool(tool);
      expect(chat.store).toBe(before);
      chat.destroy();
    });

    test("goes back to the composer when the page resets every new connection", async () => {
      const { chat, agents, sent, submit } = gatedChat("nothing");
      chat.element.addEventListener("acp-connect", () => chat.setFetch(undefined));
      submit("hello");
      await until(() => composerInput(chat).value !== "");
      const connections = agents.length;
      await settle();
      expect(agents.length).toBe(connections);
      expect(sent()).toEqual([]);
      expect(composerInput(chat).value).toBe("hello");
      expect(chat.shadowRoot.querySelector(".error")!.textContent).toContain("reset");
      chat.destroy();
    });

    test("is withdrawn when the conversation is ended", async () => {
      const ends: ((chat: AcpChat) => unknown)[] = [
        (chat) => chat.newSession(),
        (chat) => chat.shadowRoot.querySelector<HTMLButtonElement>('[title="Start a new conversation"]')!.click(),
        (chat) => chat.resume("stale").catch(() => {}),
        (chat) => chat.destroy(),
      ];
      for (const end of ends) {
        for (const text of ["hello", "/slow"]) {
          const { chat, sent, release } = slowChat();
          await chat.connect();
          type(chat, text);
          chat.shadowRoot.querySelector<HTMLFormElement>("form.composer")!.requestSubmit();
          const ended = end(chat);
          release();
          await ended;
          await new Promise((r) => setTimeout(r, 20));
          expect(sent).toEqual([]);
          chat.destroy();
        }
      }
    });
  });

  const review = {
    name: "review",
    description: "Review a file",
    arguments: [
      { name: "file", description: "Path", required: true },
      { name: "focus", description: "What to look at" },
    ],
    template: "Review {file}. Focus: {focus}. Keep {braces}.",
  };
  const summary = { name: "summarize", description: "Summarize the page", template: "Summarize this page." };
  const recipe = {
    uri: "page://recipe",
    name: "Current recipe",
    description: "The recipe on screen",
    mimeType: "text/markdown",
    read: () => "# Pancakes\n\n2 eggs",
  };

  test("fillPromptTemplate and renderPagePrompt", async () => {
    expect(fillPromptTemplate(review.template, { file: "a.ts" }, review.arguments)).toBe(
      "Review a.ts. Focus: . Keep {braces}.",
    );
    expect(fillPromptTemplate("{x}{x} {y}", { x: "1", y: "<b>" })).toBe("11 <b>");
    expect(await renderPagePrompt(review, { file: "b.ts", focus: "names" })).toEqual([
      { type: "text", text: "Review b.ts. Focus: names. Keep {braces}." },
    ]);
    const blocks = await renderPagePrompt(
      {
        name: "f",
        template: async (a) => [
          { type: "text", text: `hi ${a.who}` },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
      },
      { who: "you" },
    );
    expect(blocks).toEqual([
      { type: "text", text: "hi you" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);
  });

  test("the page MCP server answers prompts/* and resources/*", async () => {
    const server = createPageToolServer();
    server.prompts.set("review", review);
    server.resources.set(recipe.uri, recipe);
    server.resources.set("page://bytes", {
      uri: "page://bytes",
      name: "Bytes",
      read: () => new Uint8Array([1, 2, 255]),
    });
    const call = async (method: string, params: Record<string, unknown> = {}) =>
      (await server.handleRequest({ jsonrpc: "2.0", id: 1, method, params }))!;
    const init = (await call("initialize")).result as { capabilities: Record<string, unknown> };
    expect(init.capabilities).toEqual({ tools: {}, prompts: {}, resources: {} });
    expect((await call("server/discover")).result).toMatchObject({
      resultType: "complete",
      ttlMs: 0,
      cacheScope: "private",
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {}, prompts: {}, resources: {} },
    });
    expect((await call("prompts/list")).result).toEqual({
      prompts: [
        {
          name: "review",
          description: "Review a file",
          arguments: [
            { name: "file", description: "Path", required: true },
            { name: "focus", description: "What to look at" },
          ],
        },
      ],
    });
    expect((await call("prompts/get", { name: "review", arguments: { file: "x.ts" } })).result).toEqual({
      description: "Review a file",
      messages: [{ role: "user", content: { type: "text", text: "Review x.ts. Focus: . Keep {braces}." } }],
    });
    expect((await call("prompts/get", { name: "review", arguments: {} })).error?.code).toBe(-32602);
    expect((await call("prompts/get", { name: "nope" })).error?.code).toBe(-32602);
    expect((await call("resources/list")).result).toEqual({
      resources: [
        {
          uri: "page://recipe",
          name: "Current recipe",
          description: "The recipe on screen",
          mimeType: "text/markdown",
        },
        { uri: "page://bytes", name: "Bytes" },
      ],
    });
    expect((await call("resources/read", { uri: "page://recipe" })).result).toEqual({
      contents: [{ uri: "page://recipe", mimeType: "text/markdown", text: "# Pancakes\n\n2 eggs" }],
    });
    expect((await call("resources/read", { uri: "page://bytes" })).result).toEqual({
      contents: [{ uri: "page://bytes", mimeType: "application/octet-stream", blob: "AQL/" }],
    });
    expect((await call("resources/read", { uri: "page://missing" })).error?.code).toBe(-32002);
  });

  test("the store keeps the agent's slash commands", async () => {
    const agent = promptAgent({}, [{ type: "command", name: "compact", description: "Compact the context" }]);
    const chat = mountAcpChat(host(), { storage: httpStorage(), createTransport: () => agent.transport });
    await chat.connect();
    await until(() => chat.store!.getSnapshot().availableCommands.length > 0);
    expect(chat.store!.getSnapshot().availableCommands[0]!.name).toBe("compact");
    chat.destroy();
  });

  test("the / menu lists page prompts and agent commands, filters and inserts commands", async () => {
    const agent = promptAgent({}, [
      {
        type: "command",
        name: "compact",
        description: "Compact the context",
        input: { type: "text", hint: "instructions" },
      },
      { type: "command", name: "review-pr", description: "Review a pull request" },
    ]);
    const chat = mountAcpChat(host(), {
      storage: httpStorage(),
      createTransport: () => agent.transport,
      prompts: [review, summary],
    });
    await chat.connect();
    await until(() => chat.store!.getSnapshot().availableCommands.length === 2);
    type(chat, "/");
    expect(menuItems(chat)).toEqual(["/review", "/summarize", "/compact", "/review-pr"]);
    const tags = Array.from(chat.shadowRoot.querySelectorAll(".menu-item .menu-tag")).map((t) => t.textContent);
    expect(tags).toEqual(["page", "page", "agent", "agent"]);
    expect(chat.shadowRoot.querySelector(".menu-item .menu-hint")?.textContent).toBe("<file> [focus]");
    expect(composerInput(chat).getAttribute("aria-activedescendant")).toBe("acp-menu-0");
    type(chat, "/rev");
    expect(menuItems(chat)).toEqual(["/review", "/review-pr"]);
    type(chat, "/comp");
    expect(menuItems(chat)).toEqual(["/compact"]);
    type(chat, "/zzz");
    expect(menuItems(chat)).toEqual([]);
    // Arrows move, Enter picks: an agent command is inserted as text for the agent.
    type(chat, "/");
    key(chat, "ArrowDown");
    key(chat, "ArrowDown");
    key(chat, "ArrowUp");
    key(chat, "ArrowDown");
    expect(chat.shadowRoot.querySelector(".menu-item.active .menu-name")?.textContent).toBe("/compact");
    key(chat, "Enter");
    expect(composerInput(chat).value).toBe("/compact ");
    expect(menuItems(chat)).toEqual([]);
    expect(agent.prompts).toHaveLength(0);
    // Esc closes the menu until the input changes; a space ends the command name.
    type(chat, "/re");
    key(chat, "Escape");
    expect(menuItems(chat)).toEqual([]);
    type(chat, "/rev");
    expect(menuItems(chat).length).toBe(2);
    type(chat, "/review now");
    expect(menuItems(chat)).toEqual([]);
    // Sending the inserted command sends it as text.
    type(chat, "/compact keep the plan");
    key(chat, "Enter");
    await until(() => agent.prompts.length === 1);
    expect(agent.prompts[0]).toEqual([{ type: "text", text: "/compact keep the plan" }]);
    chat.destroy();
  });

  test("a page prompt without arguments is filled in and sent; one with arguments asks for them", async () => {
    const agent = promptAgent({});
    const el = host();
    const runs: unknown[] = [];
    el.addEventListener("acp-prompt-run", (e) => runs.push((e as CustomEvent).detail));
    const chat = mountAcpChat(el, {
      storage: httpStorage(),
      createTransport: () => agent.transport,
      prompts: [summary],
    });
    chat.addPrompt(review);
    type(chat, "/sum");
    key(chat, "Enter");
    await until(() => agent.prompts.length === 1);
    expect(agent.prompts[0]).toEqual([{ type: "text", text: "Summarize this page." }]);
    expect(composerInput(chat).value).toBe("");
    await until(() => chat.store!.getSnapshot().status === "ready");

    type(chat, "/review");
    key(chat, "Enter");
    const form = chat.shadowRoot.querySelector(".prompt-args")!;
    expect(form.hasAttribute("hidden")).toBe(false);
    const inputs = Array.from(form.querySelectorAll("input"));
    expect(inputs.map((i) => i.getAttribute("aria-label"))).toEqual(["file", "focus"]);
    expect(Array.from(form.querySelectorAll(".field > span")).map((s) => s.textContent)).toEqual([
      "file",
      "focus (optional)",
    ]);
    // A required argument left empty: not sent, the field is marked.
    key(chat, "Enter", inputs[1]!);
    expect(inputs[0]!.hasAttribute("aria-invalid")).toBe(true);
    expect(agent.prompts).toHaveLength(1);
    inputs[0]!.value = "src/<main>.ts";
    key(chat, "Enter", inputs[0]!);
    await until(() => agent.prompts.length === 2);
    expect(agent.prompts[1]).toEqual([{ type: "text", text: "Review src/<main>.ts. Focus: . Keep {braces}." }]);
    expect(form.hasAttribute("hidden")).toBe(true);
    await until(() => chat.store!.getSnapshot().status === "ready");

    // Typed with its one required argument after the name: runs at once.
    chat.addPrompt({ name: "explain", arguments: [{ name: "topic", required: true }], template: "Explain {topic}." });
    type(chat, "/explain fillets and chamfers");
    key(chat, "Escape");
    key(chat, "Enter");
    await until(() => agent.prompts.length === 3);
    expect(agent.prompts[2]).toEqual([{ type: "text", text: "Explain fillets and chamfers." }]);
    expect(runs).toEqual([
      { name: "summarize", arguments: {}, content: [{ type: "text", text: "Summarize this page." }] },
      {
        name: "review",
        arguments: { file: "src/<main>.ts", focus: "" },
        content: [{ type: "text", text: "Review src/<main>.ts. Focus: . Keep {braces}." }],
      },
      {
        name: "explain",
        arguments: { topic: "fillets and chamfers" },
        content: [{ type: "text", text: "Explain fillets and chamfers." }],
      },
    ]);
    // Cancel closes the form without sending.
    type(chat, "/review");
    key(chat, "Enter");
    (Array.from(form.querySelectorAll("button")).find((b) => b.textContent === "Cancel") as HTMLButtonElement).click();
    expect(form.hasAttribute("hidden")).toBe(true);
    expect(agent.prompts).toHaveLength(3);
    chat.destroy();
  });

  test("the @ picker attaches resources as removable chips", async () => {
    const el = host();
    const attachedEvents: string[] = [];
    el.addEventListener("acp-resource-attached", (e) => attachedEvents.push((e as CustomEvent).detail.resource.uri));
    const chat = mountAcpChat(el, {
      storage: httpStorage(),
      createTransport: () => promptAgent({}).transport,
      resources: [recipe],
    });
    chat.addResource({ uri: "page://selection", name: "Selection", read: () => "face 3" });
    type(chat, "look at @");
    expect(menuItems(chat)).toEqual(["Current recipe", "Selection"]);
    type(chat, "look at @sel and more", "look at @sel".length);
    expect(menuItems(chat)).toEqual(["Selection"]);
    key(chat, "Enter");
    expect(composerInput(chat).value).toBe("look at  and more");
    const chips = () =>
      Array.from(chat.shadowRoot.querySelectorAll(".res-chips .res-chip")).map(
        (c) => c.querySelector(".res-name")!.textContent,
      );
    expect(chips()).toEqual(["Selection"]);
    // An attached resource is not offered again.
    type(chat, "@");
    expect(menuItems(chat)).toEqual(["Current recipe"]);
    (chat.shadowRoot.querySelector(".menu-item") as HTMLElement).click();
    expect(chips()).toEqual(["Selection", "Current recipe"]);
    expect(attachedEvents).toEqual(["page://selection", "page://recipe"]);
    (chat.shadowRoot.querySelector('.res-chips button[aria-label="Remove Selection"]') as HTMLButtonElement).click();
    expect(chips()).toEqual(["Current recipe"]);
    // "a@b" is not a mention.
    type(chat, "mail a@b");
    expect(menuItems(chat)).toEqual([]);
    chat.destroy();
  });

  test("resources go embedded to an agent with embeddedContext", async () => {
    const agent = promptAgent({ prompt: { embeddedContext: {} } });
    const el = host();
    const fallbacks: unknown[] = [];
    el.addEventListener("acp-context-fallback", (e) => fallbacks.push((e as CustomEvent).detail));
    const chat = mountAcpChat(el, {
      storage: httpStorage(),
      createTransport: () => agent.transport,
      resources: [recipe],
      getContext: () => ({ uri: "page://selection", name: "Selection", text: "face 3" }),
    });
    type(chat, "@rec");
    key(chat, "Enter");
    type(chat, "double it");
    key(chat, "Enter");
    await until(() => agent.prompts.length === 1);
    expect(agent.prompts[0]).toEqual([
      { type: "text", text: "double it" },
      {
        type: "resource",
        resource: { uri: "page://selection", mimeType: "text/plain", text: "face 3" },
        _meta: { "acp-web/resource": { uri: "page://selection", name: "Selection" } },
      },
      {
        type: "resource",
        resource: { uri: "page://recipe", mimeType: "text/markdown", text: "# Pancakes\n\n2 eggs" },
        _meta: { "acp-web/resource": { uri: "page://recipe", name: "Current recipe" } },
      },
    ]);
    expect(fallbacks).toEqual([]);
    expect(chat.shadowRoot.querySelector(".notice")).toBeNull();
    // The message shows the resources as chips, not their content; the composer's chips are gone.
    await until(() => chat.shadowRoot.querySelector(".msg-list .msg-user"));
    const user = chat.shadowRoot.querySelector(".msg-list .msg-user")!;
    expect(user.querySelector(".text")?.textContent).toBe("double it");
    expect(Array.from(user.querySelectorAll(".res-chip")).map((c) => c.textContent)).toEqual([
      "Selection",
      "Current recipe",
    ]);
    expect(chat.shadowRoot.querySelectorAll(".res-chips .res-chip")).toHaveLength(0);
    chat.destroy();
  });

  test("without embeddedContext resources go as text, with a notice and an event, never dropped", async () => {
    const agent = promptAgent({ prompt: { image: {} } });
    const el = host();
    const fallbacks: { uri: string; sentAs: string; source: string }[] = [];
    el.addEventListener("acp-context-fallback", (e) => fallbacks.push((e as CustomEvent).detail));
    const chat = mountAcpChat(el, {
      storage: httpStorage(),
      createTransport: () => agent.transport,
      resources: [
        recipe,
        { uri: "page://shot", name: "Shot", mimeType: "image/png", read: () => new Uint8Array([137, 80, 78, 71]) },
        { uri: "page://broken", name: "Broken", read: () => Promise.reject(new Error("gone")) },
      ],
      getContext: () => ({ uri: "page://selection", name: "Selection", text: "face 3" }),
    });
    for (const q of ["@Curr", "@Shot", "@Brok"]) {
      type(chat, q);
      key(chat, "Enter");
    }
    type(chat, "what now");
    key(chat, "Enter");
    await until(() => agent.prompts.length === 1);
    const meta = (uri: string, name: string) => ({ "acp-web/resource": { uri, name } });
    expect(agent.prompts[0]).toEqual([
      { type: "text", text: "what now" },
      {
        type: "text",
        text: "[Resource: Selection <page://selection>]\nface 3",
        _meta: meta("page://selection", "Selection"),
      },
      {
        type: "text",
        text: "[Resource: Current recipe <page://recipe>]\n# Pancakes\n\n2 eggs",
        _meta: meta("page://recipe", "Current recipe"),
      },
      {
        type: "image",
        data: "iVBORw==",
        mimeType: "image/png",
        uri: "page://shot",
        _meta: meta("page://shot", "Shot"),
      },
    ]);
    expect(fallbacks.map((f) => [f.uri, f.source, f.sentAs])).toEqual([
      ["page://broken", "resource", "omitted"],
      ["page://selection", "context", "text"],
      ["page://recipe", "resource", "text"],
      ["page://shot", "resource", "image"],
    ]);
    const notices = () => Array.from(chat.shadowRoot.querySelectorAll(".notice")).map((n) => n.textContent);
    expect(notices()).toEqual([
      "“Broken” could not be read, so it was not sent: gone",
      "Mock Agent doesn't accept embedded resources, so “Selection” was sent as text.",
      "Mock Agent doesn't accept embedded resources, so “Current recipe” was sent as text.",
      "Mock Agent doesn't accept embedded resources, so “Shot” was sent as an image.",
    ]);
    // The text form shows as a chip in the message, not as text.
    await until(() => chat.shadowRoot.querySelector(".msg-list .msg-user"));
    const user = chat.shadowRoot.querySelector(".msg-list .msg-user")!;
    expect(user.querySelector(".text")?.textContent).toBe("what now");
    expect(Array.from(user.querySelectorAll(".res-chip")).map((c) => c.textContent)).toEqual([
      "Selection",
      "Current recipe",
      "Shot",
    ]);
    // The context's notice shows once; the event comes every turn.
    await until(() => chat.store!.getSnapshot().status === "ready");
    await chat.send("again");
    expect(notices().filter((n) => n!.includes("Selection"))).toHaveLength(1);
    expect(fallbacks.filter((f) => f.source === "context")).toHaveLength(2);
    chat.destroy();
  });

  test("the BYOK agent takes resources embedded and gives the model their uri", async () => {
    const seen: Record<string, unknown>[] = [];
    const chat = mountAcpChat(host(), {
      storage: memoryStorage({ "acp-web:chat:v1": JSON.stringify({ apiKey: "sk-test" }) }),
      fetch: byokFetch([[{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]], seen),
      resources: [recipe],
    });
    type(chat, "@rec");
    key(chat, "Enter");
    await chat.send("double it");
    const body = seen[0] as { messages: { role: string; content: unknown }[] };
    expect(body.messages.at(-1)).toEqual({
      role: "user",
      content: "double it\n[Resource page://recipe (text/markdown)]\n# Pancakes\n\n2 eggs",
    });
    expect(chat.shadowRoot.querySelector(".notice")).toBeNull();
    chat.destroy();
  });

  test("a string from getContext still goes as text", async () => {
    const agent = promptAgent({ prompt: { embeddedContext: {} } });
    const chat = mountAcpChat(host(), {
      storage: httpStorage(),
      createTransport: () => agent.transport,
      getContext: () => "Selected: face 3",
    });
    await chat.send("hi");
    expect(agent.prompts[0]).toEqual([
      { type: "text", text: "hi" },
      { type: "text", text: "Selected: face 3" },
    ]);
    chat.destroy();
  });

  test("prompt and resource text is set as text, never as HTML", async () => {
    const evil = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    const agent = promptAgent({ prompt: { embeddedContext: {} } }, [
      { type: "command", name: "x", description: evil, input: { type: "text", hint: evil } },
    ]);
    const chat = mountAcpChat(host(), {
      storage: httpStorage(),
      createTransport: () => agent.transport,
      prompts: [
        {
          name: "p",
          title: evil,
          description: evil,
          arguments: [{ name: "a", description: evil, required: true }],
          template: `${evil}{a}`,
        },
      ],
      resources: [{ uri: `page://${evil}`, name: evil, title: evil, description: evil, read: () => evil }],
    });
    await chat.connect();
    await until(() => chat.store!.getSnapshot().availableCommands.length === 1);
    const root = chat.shadowRoot;
    const inert = () => {
      assertInert(root.querySelector(".messages")!);
      assertInert(root.querySelector(".composer")!);
    };
    type(chat, "/");
    expect(menuItems(chat)).toEqual(["/p", "/x"]);
    inert();
    expect(root.querySelector(".menu img, .menu script")).toBeNull();
    expect(root.querySelector(".menu-desc")?.textContent).toBe(evil);
    type(chat, "@");
    inert();
    expect(root.querySelector(".menu-item .menu-name")?.textContent).toBe(evil);
    key(chat, "Enter");
    expect(root.querySelector(".res-chips .res-name")?.textContent).toBe(evil);
    type(chat, "/p");
    key(chat, "Enter");
    const arg = root.querySelector(".prompt-args input") as HTMLInputElement;
    expect(arg.placeholder).toBe(evil);
    arg.value = evil;
    key(chat, "Enter", arg);
    await until(() => agent.prompts.length === 1);
    await until(() => root.querySelector(".msg-list .msg-user"));
    const user = root.querySelector(".msg-list .msg-user")!;
    expect(user.querySelector(".text")?.textContent).toBe(evil + evil);
    expect(user.querySelector(".res-chip")?.textContent).toBe(evil);
    inert();
    expect(root.querySelector(".messages img, .composer img, script")).toBeNull();
    chat.destroy();
  });
});

describe("the agent's notices and compactions", () => {
  /** An agent that sends `updates` on a prompt and then is idle. */
  function agentWith(updates: object[]): () => AcpTransport {
    return () => {
      const [client, side] = createMemoryTransportPair();
      const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
      side.onMessage((raw) => {
        const { id, method } = raw as unknown as { id: number; method: string };
        if (method === "initialize")
          send({ id, result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: {} } });
        if (method === "session/new") send({ id, result: { sessionId: "s" } });
        if (method !== "session/prompt") return;
        send({ id, result: { messageId: `u${id}` } });
        const idle = { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" };
        for (const update of [...updates, idle]) send({ method: "session/update", params: { sessionId: "s", update } });
      });
      return client;
    };
  }
  const mount = (updates: object[]) =>
    mountAcpChat(host(), {
      createTransport: agentWith(updates),
      modes: ["http"],
      defaultSettings: { httpUrl: "https://agent.example/" },
      storage: null,
    });
  const ask = (chat: AcpChat) => {
    composerInput(chat).value = "hi";
    chat.shadowRoot.querySelector<HTMLFormElement>("form.composer")!.requestSubmit();
  };
  const say = (messageId: string, text: string) => ({
    sessionUpdate: "agent_message_chunk",
    messageId,
    content: { type: "text", text },
  });

  test("a notice shows with its severity and goes with a click", async () => {
    const chat = mount([
      { sessionUpdate: "notice", severity: "warning", title: "Stop says: lint failed", description: "2 problems" },
      { sessionUpdate: "notice", severity: "error", title: "MCP server unavailable" },
      { sessionUpdate: "notice", severity: "warning", title: "Stop says: lint failed", description: "2 problems" },
      say("m1", "Done."),
    ]);
    ask(chat);
    const shown = () => Array.from(chat.shadowRoot.querySelectorAll<HTMLElement>(".agent-notice"));
    await until(() => shown().length === 2 && shown()[0]!.textContent!.includes("2×"));
    expect(shown().map((el) => [el.dataset.severity, el.getAttribute("role")])).toEqual([
      ["warning", "status"],
      ["error", "alert"],
    ]);
    expect(shown()[0]!.querySelector("strong")!.textContent).toBe("Stop says: lint failed (2×)");
    expect(shown()[0]!.textContent).toContain("2 problems");
    // The answer has none of it.
    expect(chat.shadowRoot.querySelector(".msg-assistant .md")!.textContent!.trim()).toBe("Done.");
    shown()[0]!.querySelector<HTMLButtonElement>(".notice-close")!.click();
    await until(() => shown().length === 1);
    expect(shown()[0]!.textContent).toContain("MCP server unavailable");
    chat.destroy();
  });

  test("a compaction is a line between the messages, with its summary to open", async () => {
    const compaction = (extra: object) => ({ sessionUpdate: "compaction_update", compactionId: "c1", ...extra });
    const chat = mount([
      say("m1", "Before."),
      compaction({ status: "in_progress" }),
      { sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "**Kept:** " } },
      compaction({ status: "completed" }),
      { sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "the plan." } },
      say("m2", "After."),
      compaction({ compactionId: "c2", status: "failed", error: "No room" }),
    ]);
    ask(chat);
    const rows = () =>
      Array.from(chat.shadowRoot.querySelectorAll<HTMLElement>(".msg-list > *")).map((el) =>
        el.classList.contains("compaction")
          ? `[${el.dataset.status}] ${(el.querySelector("details:not([hidden]) summary") ?? el.querySelector(".compaction-label"))!.textContent}`
          : (el.querySelector(".md")?.textContent || el.textContent)!.trim(),
      );
    await until(() => rows().length === 5 && rows()[3] === "After.");
    expect(rows()).toEqual([
      "hi",
      "Before.",
      "[completed] Conversation compacted",
      "After.",
      "[failed] Compacting failed: No room",
    ]);
    const first = chat.shadowRoot.querySelector<HTMLElement>(".compaction")!;
    await until(() => first.querySelector(".md strong"));
    expect(first.querySelector(".md")!.textContent!.trim()).toBe("Kept: the plan.");
    // Without a summary there is nothing to open.
    const failed = chat.shadowRoot.querySelectorAll<HTMLElement>(".compaction")[1]!;
    expect(failed.querySelector("details")!.hidden).toBe(true);
    chat.destroy();
  });
});

describe("subagents", () => {
  test("each has a card with its own conversation, a Stop button and named requests", async () => {
    const sent: { id?: number; method?: string; params?: { sessionId?: string }; result?: unknown }[] = [];
    let send = (_: object) => {};
    const chat = mountAcpChat(host(), {
      createTransport: () => {
        const [client, side] = createMemoryTransportPair();
        send = (m) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
        side.onMessage((raw) => {
          const msg = raw as (typeof sent)[number];
          sent.push(msg);
          const { id, method } = msg;
          if (method === "initialize")
            send({ id, result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: {} } });
          if (method === "session/new") send({ id, result: { sessionId: "s" } });
          if (method === "session/prompt") send({ id, result: { messageId: "u" } });
        });
        return client;
      },
      modes: ["http"],
      defaultSettings: { httpUrl: "https://agent.example/" },
      storage: null,
    });
    const up = (sessionId: string, sessionUpdate: string, fields: object) =>
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
    const say = (sessionId: string, messageId: string, text: string) =>
      up(sessionId, "agent_message", { messageId, content: [{ type: "text", text }] });
    const calls: unknown[] = [];
    chat.element.addEventListener("acp-tool-call", (e) => {
      const { toolCall, subagent } = (e as CustomEvent).detail;
      calls.push([toolCall.title, subagent]);
    });
    const root = chat.shadowRoot;
    composerInput(chat).value = "hi";
    root.querySelector<HTMLFormElement>("form.composer")!.requestSubmit();
    await until(() => sent.some((m) => m.method === "session/prompt"));

    say("s", "m1", "I'll ask someone.");
    up("s", "subagent_update", { sessionId: "c1", title: "Investigator", capabilities: { cancel: {} } });
    const task = { senderSessionId: "s", recipientSessionId: "c1", content: [{ type: "text", text: "Find **it**" }] };
    up("s", "session_message", { messageId: "t", ...task });
    up("c1", "session_message", { messageId: "t", ...task });
    up("c1", "state_update", { state: "running" });
    up("c1", "tool_call_update", { toolCallId: "x", title: "Read a.ts", status: "in_progress" });
    up("c1", "subagent_update", { sessionId: "c2", title: "Helper", state: { state: "running" } });
    say("c2", "m1", "Helping.");
    say("s", "m2", "Meanwhile.");

    const card = () => root.querySelector<HTMLElement>(".msg-list > .subagent")!;
    await until(() =>
      card()?.querySelector(".subagent .subagent .msg-assistant .md")?.textContent?.includes("Helping."),
    );
    await until(() => root.querySelector(".msg-list")!.textContent!.includes("Meanwhile."));
    const shown = Array.from(root.querySelector(".msg-list")!.children).filter((el) => !(el as HTMLElement).hidden);
    expect(shown.map((el) => el.classList.item(1) ?? el.className)).toEqual([
      ...["msg-user", "msg-assistant", "subagent", "msg-assistant"],
    ]);
    expect(card().querySelector(".subagent-name")!.textContent).toBe("Investigator");
    expect(card().querySelector(".subagent-doing")!.textContent).toBe("Running Read a.ts…");
    const asked = card().querySelector<HTMLDetailsElement>(".msg-session")!;
    expect([asked.open, asked.querySelector("summary")!.textContent]).toEqual([true, "From the main agent"]);
    expect(asked.querySelector(".md strong")!.textContent).toBe("it");
    expect(calls).toEqual([["Read a.ts", "c1"]]);

    const options = [{ optionId: "y", name: "Yes", kind: "allow_once" }];
    send({ id: 9, method: "session/request_permission", params: { sessionId: "c1", title: "Run tests", options } });
    await until(() => root.querySelector(".permission"));
    expect(root.querySelector(".permission-title")!.textContent).toBe(
      "The subagent “Investigator” wants to: Run tests",
    );
    root.querySelector<HTMLButtonElement>(".permission button.allow")!.click();
    await until(() => sent.some((m) => m.id === 9 && m.result));

    const stop = card().querySelector<HTMLButtonElement>(":scope > .subagent-stop")!;
    expect(card().querySelector<HTMLElement>(".subagent .subagent .subagent-stop")!.hidden).toBe(true); // can't be cancelled
    stop.click();
    await until(() => sent.some((m) => m.method === "session/cancel"));
    expect(sent.find((m) => m.method === "session/cancel")!.params).toEqual({ sessionId: "c1" });
    up("s", "subagent_update", { sessionId: "c1", state: { state: "idle", stopReason: "cancelled" } });
    const reply = { senderSessionId: "c1", recipientSessionId: "s", content: [{ type: "text", text: "Half of it" }] };
    up("s", "session_message", { messageId: "r", ...reply });
    await until(() => stop.hidden && root.querySelector(".msg-list > .msg-session:not([hidden])"));
    expect(card().querySelector(".subagent-doing")!.textContent).toBe("Cancelled.");
    const line = root.querySelector<HTMLDetailsElement>(".msg-list > .msg-session:not([hidden])")!;
    expect([line.open, line.querySelector("summary")!.textContent]).toEqual([false, "From Investigator"]);

    // One that says nothing itself has a card as soon as one below it has something to show.
    up("s", "subagent_update", { sessionId: "c3", title: "Coordinator" });
    up("c3", "subagent_update", { sessionId: "c4", title: "Worker" });
    say("c4", "m1", "Working.");
    const names = () => Array.from(root.querySelectorAll(".subagent-name"), (el) => el.textContent);
    await until(() => names().includes("Worker"));
    expect(names()).toEqual(["Investigator", "Helper", "Coordinator", "Worker"]);

    chat.newSession();
    expect(root.querySelector(".msg-list")!.children).toHaveLength(0);
    chat.destroy();
  });
});

describe("composer file attachments (paste, drag-and-drop, file picker)", () => {
  function agentCapturing(promptCaps: { image?: object; embeddedContext?: object }, failPrompt = false) {
    const prompts: ContentBlock[][] = [];
    const createTransport = () => {
      const [client, side] = createMemoryTransportPair();
      const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
      side.onMessage((raw) => {
        const msg = raw as { id?: number; method?: string; params?: { prompt?: ContentBlock[] } };
        const { id, method } = msg;
        if (method === "initialize") {
          send({
            id,
            result: {
              protocolVersion: 2,
              info: { name: "a", version: "1" },
              capabilities: { session: { prompt: promptCaps } },
            },
          });
        } else if (method === "session/new") {
          send({ id, result: { sessionId: "s" } });
        } else if (method === "session/prompt") {
          prompts.push(msg.params?.prompt ?? []);
          if (failPrompt) {
            send({ id, error: { code: -32603, message: "boom" } });
          } else {
            send({ id, result: { messageId: `u${prompts.length}` } });
            send({
              method: "session/update",
              params: {
                sessionId: "s",
                update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
              },
            });
          }
        }
      });
      return client;
    };
    return { prompts, createTransport };
  }

  function makePasteEvent(files: File[], plainText = ""): Event {
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", {
      value: {
        items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
        files,
        getData: (t: string) => (t === "text/plain" ? plainText : ""),
      },
    });
    return ev;
  }

  function makeDropEvent(type: "dragover" | "dragleave" | "drop", files: File[]): Event {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "dataTransfer", {
      value: {
        types: files.length > 0 ? ["Files"] : [],
        files,
        items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
        dropEffect: "none",
      },
    });
    return ev;
  }

  test("pastes images as previewable/removable thumbnail chips and sends them even without text", async () => {
    const { prompts, createTransport } = agentCapturing({ image: {}, embeddedContext: {} });
    const chat = mountAcpChat(host(), {
      createTransport,
      modes: ["http"],
      defaultSettings: { httpUrl: "https://agent.example/" },
      storage: null,
    });
    const root = chat.shadowRoot;
    const input = composerInput(chat);
    const png1 = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    const png2 = new File([new Uint8Array([1, 2, 3, 4])], "second.png", { type: "image/png" });

    const paste1 = makePasteEvent([png1, png2]);
    input.dispatchEvent(paste1);
    expect(paste1.defaultPrevented).toBe(true);
    await until(() => root.querySelectorAll(".img-chips .img-chip").length === 2);

    // Preview opens lightbox; remove drops the second image
    root.querySelector<HTMLButtonElement>(".img-chip .img-thumb")!.click();
    expect(root.querySelector<HTMLDialogElement>("dialog.lightbox")!.open).toBe(true);
    root.querySelector<HTMLDialogElement>("dialog.lightbox")!.close();
    root.querySelector<HTMLButtonElement>('button[aria-label="Remove second.png"]')!.click();
    expect(root.querySelectorAll(".img-chips .img-chip")).toHaveLength(1);

    // Submit with empty text still sends the pasted image
    root.querySelector<HTMLFormElement>("form.composer")!.requestSubmit();
    await until(() => prompts.length === 1);
    expect(prompts[0]).toEqual([{ type: "image", mimeType: "image/png", data: btoa("\x89PNG") }]);
    expect(root.querySelector<HTMLElement>(".img-chips")!.hidden).toBe(true);
    chat.destroy();
  });

  test("mixed text + image paste preserves default text paste and attaches the image", async () => {
    const { createTransport } = agentCapturing({ image: {} });
    const chat = mountAcpChat(host(), {
      createTransport,
      modes: ["http"],
      defaultSettings: { httpUrl: "https://agent.example/" },
      storage: null,
    });
    const paste = makePasteEvent([new File([new Uint8Array([1, 2])], "pic.webp", { type: "image/webp" })], "hello");
    composerInput(chat).dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(false);
    await until(() => chat.shadowRoot.querySelectorAll(".img-chips .img-chip").length === 1);
    chat.destroy();
  });

  test("drag-and-drop attaches PDFs and text/code files and respects embeddedContext fallback", async () => {
    const { prompts, createTransport } = agentCapturing({ image: {}, embeddedContext: {} });
    const chat = mountAcpChat(host(), {
      createTransport,
      modes: ["http"],
      defaultSettings: { httpUrl: "https://agent.example/" },
      storage: null,
    });
    const root = chat.shadowRoot;
    const composer = root.querySelector<HTMLFormElement>("form.composer")!;
    const pdf = new File([new Uint8Array([37, 80, 68, 70])], "invoice.pdf", { type: "application/pdf" });
    const ts = new File(["export const x = 1;\n"], "code.ts", { type: "video/mp2t" });

    const over = makeDropEvent("dragover", [pdf, ts]);
    composer.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    expect(composer.classList.contains("drag-over")).toBe(true);

    const drop = makeDropEvent("drop", [pdf, ts]);
    composer.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(composer.classList.contains("drag-over")).toBe(false);
    await until(() => root.querySelectorAll(".res-chips .file-chip").length === 2);

    composerInput(chat).value = "Inspect these";
    composer.requestSubmit();
    await until(() => prompts.length === 1);
    expect(prompts[0]!.map((b) => b.type)).toEqual(["text", "resource", "resource"]);
    const pdfBlock = prompts[0]![1] as Extract<ContentBlock, { type: "resource" }>;
    expect("blob" in pdfBlock.resource && pdfBlock.resource.mimeType).toBe("application/pdf");
    expect(pdfBlock.resource.uri).toEndWith("/invoice.pdf");
    const tsBlock = prompts[0]![2] as Extract<ContentBlock, { type: "resource" }>;
    expect("text" in tsBlock.resource && tsBlock.resource.text).toBe("export const x = 1;\n");
    chat.destroy();

    // Without embeddedContext: text file falls back to inline text, PDF is omitted with a notice
    const plain = agentCapturing({});
    const chat2 = mountAcpChat(host(), {
      createTransport: plain.createTransport,
      modes: ["http"],
      defaultSettings: { httpUrl: "https://agent.example/" },
      storage: null,
    });
    const fallbacks: unknown[] = [];
    chat2.element.addEventListener("acp-context-fallback", (e) => {
      const { name, sentAs } = (e as CustomEvent).detail;
      fallbacks.push([name, sentAs]);
    });
    const composer2 = chat2.shadowRoot.querySelector<HTMLFormElement>("form.composer")!;
    composer2.dispatchEvent(makeDropEvent("drop", [pdf, ts]));
    await until(() => chat2.shadowRoot.querySelectorAll(".res-chips .file-chip").length === 2);
    composer2.requestSubmit();
    await until(() => plain.prompts.length === 1);
    expect(fallbacks).toEqual([
      ["invoice.pdf", "omitted"],
      ["code.ts", "text"],
    ]);
    chat2.destroy();
  });

  test("Attach button triggers file input, rejects unsupported/binary files, escapes names, and restores on failure", async () => {
    const { createTransport } = agentCapturing({ image: {}, embeddedContext: {} }, true);
    const chat = mountAcpChat(host(), {
      createTransport,
      modes: ["http"],
      defaultSettings: { httpUrl: "https://agent.example/" },
      storage: null,
    });
    const root = chat.shadowRoot;
    const attachBtn = root.querySelector<HTMLButtonElement>(".attach-btn")!;
    const fileInput = root.querySelector<HTMLInputElement>('input[type="file"]')!;
    let clicked = false;
    fileInput.click = () => {
      clicked = true;
    };
    attachBtn.click();
    expect(clicked).toBe(true);

    // Pick an unsupported zip, a binary .txt (NUL byte), and a valid image + text file with HTML in its name
    const evilName = '<img src=x onerror="boom">.txt';
    const zip = new File([new Uint8Array([80, 75, 3, 4])], "archive.zip", { type: "application/zip" });
    const fakeTxt = new File([new Uint8Array([65, 0, 66])], "binary.txt", { type: "text/plain" });
    const goodTxt = new File(["hello"], evilName, { type: "text/plain" });
    const goodImg = new File([new Uint8Array([1, 2, 3])], "pic.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { configurable: true, value: [zip, fakeTxt, goodTxt, goodImg] });
    fileInput.dispatchEvent(new Event("change"));

    await until(() => root.querySelectorAll(".img-chips .img-chip").length === 1);
    expect(root.querySelectorAll(".res-chips .file-chip")).toHaveLength(1);
    // Untrusted filename is rendered as text, never parsed as HTML
    expect(root.querySelector(".res-chips .file-chip .res-name")!.textContent).toBe(evilName);
    expect(root.querySelector(".res-chips .file-chip img")).toBeNull();
    // Unsupported and binary files produced notices
    const noticeText = Array.from(root.querySelectorAll(".notice"), (el) => el.textContent).join("\n");
    expect(noticeText).toContain("archive.zip");
    expect(noticeText).toContain("binary.txt");

    // Failed send restores pasted image and file chips back into the composer
    root.querySelector<HTMLFormElement>("form.composer")!.requestSubmit();
    await until(() => root.querySelector(".error")?.textContent?.includes("boom"));
    expect(root.querySelectorAll(".img-chips .img-chip")).toHaveLength(1);
    expect(root.querySelectorAll(".res-chips .file-chip")).toHaveLength(1);
    chat.destroy();

    // fileAttachments: false hides the button and ignores paste/drop
    const disabled = mountAcpChat(host(), { storage: null, fileAttachments: false });
    expect(disabled.shadowRoot.querySelector<HTMLButtonElement>(".attach-btn")!.hidden).toBe(true);
    composerInput(disabled).dispatchEvent(makePasteEvent([goodImg]));
    await Bun.sleep(10);
    expect(disabled.shadowRoot.querySelectorAll(".img-chips .img-chip")).toHaveLength(0);
    disabled.destroy();
  });
});
