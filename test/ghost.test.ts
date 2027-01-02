import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, jest, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { DecisionAnswer, DecisionProvider, DecisionRequest, FetchLike } from "../src/index.js";
import type { GhostContext, GhostSource } from "../src/ui/ghost.js";
import type { AcpChatOptions } from "../src/ui/index.js";

const NativeResponse = Response;
GlobalRegistrator.register({ url: "https://demo.example/" });
afterAll(() => GlobalRegistrator.unregister());

// Counts imports of acp-web/ui/ghost: the chat must load it only with the `ghost` option.
// A second instance of the module (another specifier), handed out by the mock below.
const realSpecifier = "../src/ui/ghost.ts?real";
const real = (await import(realSpecifier)) as typeof import("../src/ui/ghost.js");
let ghostImports = 0;
mock.module(fileURLToPath(import.meta.resolve("../src/ui/ghost.ts")), () => {
  ghostImports++;
  return real;
});

const { mountAcpChat, loadSettings, defaultSettings } = await import("../src/ui/index.js");
const { builtinGhostSource, builtinLanguageModel, cleanSuggestion, ghostPrompt, requestByokSuggestion } = real;

type Chat = ReturnType<typeof mountAcpChat>;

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

/** Lets awaited promises settle (works under fake timers). */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function host(): HTMLElement {
  const el = document.createElement("div");
  document.body.append(el);
  return el;
}

const inputOf = (chat: Chat) => chat.shadowRoot.querySelector(".composer textarea") as HTMLTextAreaElement;
const mirror = (chat: Chat) => chat.shadowRoot.querySelector(".ghost-mirror") as HTMLElement | null;
/** The suggestion on screen, or null. */
const shown = (chat: Chat) => {
  const m = mirror(chat);
  return m && !m.hidden ? m.querySelector(".ghost-text")!.textContent : null;
};

/** Types `text` as the whole input value, caret at the end (one input event). */
function type(chat: Chat, text: string): void {
  const input = inputOf(chat);
  input.focus();
  input.value = text;
  input.setSelectionRange(text.length, text.length);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function key(chat: Chat, k: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  inputOf(chat).dispatchEvent(e);
  return e;
}

/** A function source answering from `answers` by text, recording every call. */
function recorder(answers: Record<string, string> = {}, fallback = " there") {
  const calls: GhostContext[] = [];
  const source: GhostSource = (ctx) => {
    calls.push(ctx);
    return Promise.resolve(answers[ctx.text] ?? fallback);
  };
  return { calls, source };
}

async function mountGhost(ghost: AcpChatOptions["ghost"], extra: AcpChatOptions = {}) {
  const chat = mountAcpChat(host(), { storage: memoryStorage(), ghost, ...extra });
  await until(() => chat.shadowRoot.querySelector(".ghost-mirror"));
  return chat;
}

afterEach(() => jest.useRealTimers());

describe("ghost text: loading", () => {
  test("off by default: acp-web/ui/ghost is never imported, no mirror, no setting", async () => {
    const chat = mountAcpChat(host(), { storage: memoryStorage() });
    type(chat, "hello there");
    await new Promise((r) => setTimeout(r, 400));
    expect(ghostImports).toBe(0);
    expect(mirror(chat)).toBeNull();
    expect(chat.shadowRoot.querySelector(".ghost-setting")).toBeNull();
    chat.destroy();
  });

  test("with the option it loads once and adds the setting", async () => {
    const chat = await mountGhost({ source: () => null });
    expect(ghostImports).toBe(1);
    expect(chat.shadowRoot.querySelector(".ghost-toggle span")?.textContent).toBe("Suggest completions");
    expect(mirror(chat)!.getAttribute("aria-hidden")).toBe("true");
    chat.destroy();
    expect(mirror(chat)).toBeNull();
  });
});

describe("ghost text: debounce, cancel, cache", () => {
  test("asks after debounceMs without typing, with the text, cursor and turns", async () => {
    const { calls, source } = recorder();
    const chat = await mountGhost({ source });
    const events: unknown[] = [];
    chat.element.addEventListener("acp-ghost-suggestion", (e) => events.push((e as CustomEvent).detail));
    jest.useFakeTimers();
    type(chat, "hel");
    jest.advanceTimersByTime(200);
    type(chat, "hell"); // typing restarts the wait
    jest.advanceTimersByTime(349);
    expect(calls).toHaveLength(0);
    jest.advanceTimersByTime(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toBe("hell");
    expect(calls[0]!.cursor).toBe(4);
    expect(calls[0]!.messages).toEqual([]);
    await flush();
    expect(shown(chat)).toBe(" there");
    expect(mirror(chat)!.querySelector(".ghost-typed")!.textContent).toBe("hell");
    expect(events).toEqual([{ text: " there", source: "custom" }]);
    chat.destroy();
  });

  test("debounceMs and minChars are options; fewer characters ask nothing", async () => {
    const { calls, source } = recorder();
    const chat = await mountGhost({ source, debounceMs: 100, minChars: 5 });
    jest.useFakeTimers();
    type(chat, "abcd");
    jest.advanceTimersByTime(1000);
    expect(calls).toHaveLength(0);
    type(chat, "   ab   "); // whitespace doesn't count
    jest.advanceTimersByTime(1000);
    expect(calls).toHaveLength(0);
    type(chat, "abcde");
    jest.advanceTimersByTime(100);
    expect(calls).toHaveLength(1);
    chat.destroy();
  });

  test("a keystroke aborts the request in flight and hides the suggestion", async () => {
    const signals: AbortSignal[] = [];
    let answer: (s: string) => void = () => {};
    const chat = await mountGhost({
      source: ({ signal }) => {
        signals.push(signal);
        return new Promise<string>((r) => (answer = r));
      },
    });
    jest.useFakeTimers();
    type(chat, "hello");
    jest.advanceTimersByTime(350);
    expect(signals).toHaveLength(1);
    type(chat, "hello!");
    expect(signals[0]!.aborted).toBe(true);
    answer(" late"); // an aborted answer is never shown
    await flush();
    expect(shown(chat)).toBeNull();
    chat.destroy();
  });

  test("the cache re-shows a suggestion on backspace; typing it through keeps the rest", async () => {
    const { calls, source } = recorder({ hello: " world, how are you" });
    const chat = await mountGhost({ source });
    jest.useFakeTimers();
    type(chat, "hello");
    jest.advanceTimersByTime(350);
    await flush();
    expect(shown(chat)).toBe(" world, how are you");
    type(chat, "hello w"); // typed what it said
    expect(shown(chat)).toBe("orld, how are you");
    type(chat, "hello x"); // something else: gone, a new wait starts
    expect(shown(chat)).toBeNull();
    type(chat, "hello"); // backspace: from the cache at once
    expect(shown(chat)).toBe(" world, how are you");
    jest.advanceTimersByTime(1000);
    expect(calls.map((c) => c.text)).toEqual(["hello"]);
    chat.destroy();
  });

  test("no request inside a / command or an @ mention", async () => {
    const { calls, source } = recorder();
    const chat = await mountGhost({ source });
    jest.useFakeTimers();
    for (const text of ["/review", "look at @Bo", "@page"]) {
      type(chat, text);
      jest.advanceTimersByTime(1000);
    }
    expect(calls).toHaveLength(0);
    type(chat, "/review the box"); // past the command name
    jest.advanceTimersByTime(350);
    type(chat, "look at @Box now");
    jest.advanceTimersByTime(350);
    expect(calls.map((c) => c.text)).toEqual(["/review the box", "look at @Box now"]);
    chat.destroy();
  });

  test("no request with the caret before the end, or with the setting off (persisted)", async () => {
    const { calls, source } = recorder();
    const storage = memoryStorage();
    const chat = mountAcpChat(host(), { storage, storageKey: "k", ghost: { source } });
    await until(() => chat.shadowRoot.querySelector(".ghost-toggle input"));
    jest.useFakeTimers();
    type(chat, "hello world");
    inputOf(chat).setSelectionRange(3, 3);
    inputOf(chat).dispatchEvent(new Event("input", { bubbles: true }));
    jest.advanceTimersByTime(1000);
    expect(calls).toHaveLength(0);
    const box = chat.shadowRoot.querySelector(".ghost-toggle input") as HTMLInputElement;
    expect(box.checked).toBe(true);
    box.checked = false;
    box.dispatchEvent(new Event("change"));
    expect(JSON.parse(storage.data.get("k")!).ghostText).toBe(false);
    type(chat, "hello world");
    jest.advanceTimersByTime(1000);
    expect(calls).toHaveLength(0);
    chat.destroy();
    // Read back as a boolean; a wrong type is ignored.
    expect(loadSettings(storage, "k", defaultSettings()).ghostText).toBe(false);
    expect(loadSettings(memoryStorage({ k: '{"ghostText":"no"}' }), "k", defaultSettings()).ghostText).toBe(true);
  });

  test("a failing source means no suggestion and a console.debug, no error in the chat", async () => {
    const debug = console.debug;
    const logged: unknown[] = [];
    console.debug = (...args: unknown[]) => void logged.push(args);
    try {
      const chat = await mountGhost({ source: () => Promise.reject(new Error("429 rate limited")) });
      jest.useFakeTimers();
      type(chat, "hello");
      jest.advanceTimersByTime(350);
      await flush();
      expect(shown(chat)).toBeNull();
      expect(logged).toHaveLength(1);
      expect((chat.shadowRoot.querySelector(".error") as HTMLElement).hidden).toBe(true);
      chat.destroy();
    } finally {
      console.debug = debug;
    }
  });

  test("the suggestion is text only, never HTML", async () => {
    const chat = await mountGhost({ source: () => '<img src=x onerror="alert(1)"> and more' });
    jest.useFakeTimers();
    type(chat, "hello ");
    jest.advanceTimersByTime(350);
    await flush();
    expect(shown(chat)).toBe('<img src=x onerror="alert(1)"> and more');
    expect(mirror(chat)!.querySelector("img")).toBeNull();
    chat.destroy();
  });
});

describe("ghost text: keys and IME", () => {
  async function withSuggestion(suggestion = " world and more") {
    jest.useRealTimers();
    const chat = await mountGhost({ source: () => suggestion });
    jest.useFakeTimers();
    type(chat, "hello");
    jest.advanceTimersByTime(350);
    await flush();
    expect(shown(chat)).toBe(suggestion);
    return chat;
  }

  test("Tab accepts all of it (an event says so); it is never sent", async () => {
    const chat = await withSuggestion();
    const accepted: unknown[] = [];
    chat.element.addEventListener("acp-ghost-accepted", (e) => accepted.push((e as CustomEvent).detail));
    const e = key(chat, "Tab");
    expect(e.defaultPrevented).toBe(true);
    expect(inputOf(chat).value).toBe("hello world and more");
    expect(shown(chat)).toBeNull();
    expect(accepted).toEqual([{ text: " world and more", source: "custom", partial: false }]);
    expect(chat.store).toBeNull(); // nothing sent, no connection
    chat.destroy();
  });

  test("Ctrl+→ (Cmd+→) accepts the next word and keeps the rest", async () => {
    const chat = await withSuggestion();
    expect(key(chat, "ArrowRight", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(inputOf(chat).value).toBe("hello world");
    expect(shown(chat)).toBe(" and more");
    key(chat, "ArrowRight", { metaKey: true });
    expect(inputOf(chat).value).toBe("hello world and");
    expect(shown(chat)).toBe(" more");
    chat.destroy();
  });

  test("Esc, caret moves and blur dismiss it; Tab without one keeps its default", async () => {
    let chat = await withSuggestion();
    const esc = key(chat, "Escape");
    expect(esc.defaultPrevented).toBe(true);
    expect(shown(chat)).toBeNull();
    const tab = key(chat, "Tab");
    expect(tab.defaultPrevented).toBe(false);
    expect(inputOf(chat).value).toBe("hello");
    chat.destroy();

    chat = await withSuggestion();
    key(chat, "ArrowLeft");
    expect(shown(chat)).toBeNull();
    chat.destroy();

    chat = await withSuggestion();
    inputOf(chat).blur();
    expect(shown(chat)).toBeNull();
    chat.destroy();

    chat = await withSuggestion();
    key(chat, "Enter"); // sends the typed text only
    expect(shown(chat)).toBeNull();
    expect(inputOf(chat).value).toBe("");
    chat.destroy();
  });

  test("no suggestions during IME composition", async () => {
    const { calls, source } = recorder();
    const chat = await mountGhost({ source });
    jest.useFakeTimers();
    type(chat, "konni");
    const input = inputOf(chat);
    input.dispatchEvent(new Event("compositionstart"));
    jest.advanceTimersByTime(1000);
    expect(calls).toHaveLength(0);
    input.value = "konnichiwa";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    jest.advanceTimersByTime(1000);
    expect(calls).toHaveLength(0);
    // Keys during composition belong to the IME.
    expect(key(chat, "Tab", { isComposing: true } as KeyboardEventInit).defaultPrevented).toBe(false);
    input.dispatchEvent(new Event("compositionend"));
    jest.advanceTimersByTime(350);
    expect(calls.map((c) => c.text)).toEqual(["konnichiwa"]);
    chat.destroy();
  });
});

/** A chat whose only network is a made-up assistant reply. */
function conversation(reply: string): AcpChatOptions {
  return {
    defaultSettings: { apiKey: "test", provider: "openai" },
    fetch: async (url) => {
      if (!String(url).endsWith("/chat/completions")) return new NativeResponse('{"data":[]}');
      const chunk = { choices: [{ delta: { content: reply }, finish_reason: "stop" }] };
      return new NativeResponse(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  };
}

function wordHistory(...prompts: string[]) {
  return { storage: memoryStorage({ "acp-web:chat:v1:words": JSON.stringify(prompts) }) };
}

describe("ghost text: words", () => {
  test("spelling follows the typed prefix and the most common matching form", async () => {
    const chat = await mountGhost(
      { source: () => "or again" },
      wordHistory("ERROR", "ERROR", "error", "README.md", "README.md", "getUrl", "getURL", "getURL"),
    );
    jest.useFakeTimers();
    const endings = ["get", "getUr", "read", "er", "ERR"].map((start) => {
      type(chat, start);
      return shown(chat);
    });
    jest.advanceTimersByTime(350);
    await flush();
    endings.push(shown(chat));
    chat.destroy();
    expect(endings).toEqual(["URL", "l", "me.md", "ror", "OR", "OR again"]);
  });

  test("an attachment alone invalidates completions from before the reply", async () => {
    const chat = await mountGhost(
      { source: ({ messages }) => (messages.length ? " photo" : " file"), debounceMs: 1 },
      {
        ...conversation("A photo."),
        attachments: [{ label: "View", capture: () => "data:image/png;base64,AAAA" }],
      },
    );
    type(chat, "show the");
    await until(() => shown(chat));
    expect(shown(chat)).toBe(" file");
    chat.shadowRoot.querySelector<HTMLInputElement>(".attach input")!.checked = true;
    await chat.send("");
    type(chat, "show the");
    await until(() => shown(chat));
    const next = shown(chat);
    chat.destroy();
    expect(next).toBe(" photo");
  });

  test("finishes words from the last reply and remembers only sent prompts under the chat's key", async () => {
    const storage = memoryStorage();
    const options = {
      storage,
      storageKey: "desk",
      ...conversation("Try run_agent in chat.ts."),
      getContext: () => "private context",
    };
    const chat = await mountGhost({ source: "words" }, options);
    expect(chat.settings.ghostText).toBe(true);
    await chat.send("check contexter and größe in café");
    type(chat, "try r");
    expect(shown(chat)).toBeNull();
    type(chat, "try ru");
    expect(shown(chat)).toBe("n_agent");
    type(chat, "open ch");
    expect(shown(chat)).toBe("at.ts");
    type(chat, "open chat.");
    expect(shown(chat)).toBe("ts");
    key(chat, "Tab");
    expect(inputOf(chat).value).toBe("open chat.ts");
    chat.destroy();
    expect(storage.data.get("desk:words")).toBe('["check contexter and größe in café"]');

    const again = await mountGhost({ source: "words" }, { storage, storageKey: "desk" });
    type(again, "Con");
    key(again, "Tab");
    expect(inputOf(again).value).toBe("Contexter");
    type(again, "Grö");
    expect(shown(again)).toBe("ße");
    type(again, "ca");
    expect(shown(again)).toBe("fé");
    type(again, "try ru");
    expect(shown(again)).toBeNull();
    again.destroy();
  });

  test("the longest matching context wins; without storage the words last only on this page", async () => {
    const options = { ...conversation("Done."), storage: null };
    const chat = await mountGhost({ source: "words" }, options);
    await chat.send("please add carbon then add canvas then add canvas. castle castle castle");
    type(chat, "please add ca");
    expect(shown(chat)).toBe("rbon");
    type(chat, "now add ca");
    expect(shown(chat)).toBe("nvas");
    type(chat, "a ca");
    expect(shown(chat)).toBe("stle");
    chat.destroy();
    const fresh = await mountGhost({ source: "words" }, options);
    type(fresh, "please add ca");
    expect(shown(fresh)).toBeNull();
    fresh.destroy();
  });

  test("a sure word appears immediately, grows on agreement and stays put on disagreement", async () => {
    const { source, calls } = recorder({ "edit the cha": "t.ts now", "open the ch": "at.tsx instead" });
    const chat = await mountGhost({ source }, conversation("Okay."));
    await chat.send("edit the chat.ts and open the chat.ts");
    type(chat, "edit the ch");
    expect(shown(chat)).toBeNull(); // once is not enough
    await chat.send("edit the chat.ts and open the chat.ts");
    const events: unknown[] = [];
    for (const name of ["acp-ghost-suggestion", "acp-ghost-accepted"])
      chat.element.addEventListener(name, (e) => events.push((e as CustomEvent).detail));
    jest.useFakeTimers();
    type(chat, "edit the ch");
    expect(shown(chat)).toBe("at.ts");
    type(chat, "edit the cha");
    expect(shown(chat)).toBe("t.ts");
    expect(calls).toHaveLength(0);
    jest.advanceTimersByTime(350);
    await flush();
    expect(shown(chat)).toBe("t.ts now");
    key(chat, "ArrowRight", { ctrlKey: true });
    expect(shown(chat)).toBe(" now");
    type(chat, "open the ch");
    expect(shown(chat)).toBe("at.ts");
    jest.advanceTimersByTime(350);
    await flush();
    expect(shown(chat)).toBe("at.ts");
    type(chat, "open the x");
    type(chat, "open the ch");
    key(chat, "Tab");
    expect(inputOf(chat).value).toBe("open the chat.ts");
    expect(events).toEqual([
      { text: "at.ts", source: "words" },
      { text: "t.ts now", source: "custom" },
      { text: "t.ts", source: "custom", partial: true },
      { text: "at.ts", source: "words" },
      { text: "at.ts", source: "words", partial: false },
    ]);
    type(chat, "check the ch");
    expect(shown(chat)).toBe("at.ts");
    key(chat, "Escape");
    jest.advanceTimersByTime(500);
    expect(shown(chat)).toBeNull();
    expect(calls.map((c) => c.text)).toEqual(["edit the cha", "open the ch"]);
    chat.destroy();
  });
});

describe("ghost text: judge", () => {
  function decision(answer: () => DecisionAnswer | Promise<DecisionAnswer>) {
    const calls: DecisionRequest[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const judge: DecisionProvider = {
      async decide(request, options) {
        calls.push(request);
        signals.push(options?.signal);
        return { model: "test", answers: { next: await answer() } as never };
      },
    };
    return { judge, calls, signals };
  }

  test("one choice among whole words, with a gap and the end of the reply; the writer can win several words", async () => {
    const { judge, calls } = decision(() => ({ type: "choice", choice: "chart", probabilities: { chart: 0.8 } }));
    const chat = await mountGhost(
      { source: () => "art in red", judge, debounceMs: 1 },
      conversation("start " + "x".repeat(1500) + " Try chat.ts and chart."),
    );
    await chat.send("change the chassis");
    const events: unknown[] = [];
    chat.element.addEventListener("acp-ghost-accepted", (e) => events.push((e as CustomEvent).detail));
    type(chat, "change the ch");
    expect(shown(chat)).toBeNull();
    await until(() => shown(chat));
    expect(shown(chat)).toBe("art in red");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.questions).toEqual({
      next: {
        type: "choice",
        instructions: expect.any(String),
        criteria: { chart: null, chassis: null, "chat.ts": null, change: null },
      },
    });
    expect(JSON.stringify(calls[0]!.state)).toContain("change the ___");
    expect(JSON.stringify(calls[0]!.state)).toContain("Try chat.ts");
    expect(JSON.stringify(calls[0]!.state)).not.toContain("start ");
    key(chat, "Tab");
    expect(events).toEqual([{ text: "art in red", source: "custom", partial: false }]);
    chat.destroy();
  });

  test("the judge can keep a finished word, and a lone history match needs enough evidence", async () => {
    const { judge, calls } = decision(() => ({ type: "choice", choice: "file", confidence: 0.9 }));
    const writer = recorder({ "read the file": " and explain it" }, "");
    const chat = await mountGhost(
      { judge, source: writer.source, debounceMs: 1 },
      wordHistory("read the files", "open notes"),
    );
    type(chat, "read the file");
    await until(() => shown(chat));
    const continuation = shown(chat);
    type(chat, "open no");
    await until(() => writer.calls.length === 2);
    await flush();
    const lone = shown(chat);
    chat.destroy();
    expect([continuation, lone, calls.length]).toEqual([" and explain it", null, 1]);
  });

  test("typing through a local preview still asks the source and judge at minChars", async () => {
    const { judge, calls } = decision(() => ({ type: "choice", choice: "planetary", confidence: 0.9 }));
    const writer = recorder({ plane: "tary orbit" });
    const chat = await mountGhost({ judge, source: writer.source, minChars: 5 }, wordHistory("planet", "planet"));
    jest.useFakeTimers();
    type(chat, "pl");
    const preview = shown(chat);
    jest.advanceTimersByTime(350);
    expect(writer.calls).toHaveLength(0);
    type(chat, "plane");
    jest.advanceTimersByTime(350);
    jest.useRealTimers();
    await until(() => shown(chat));
    const result = shown(chat);
    chat.destroy();
    expect([preview, calls.length, result]).toEqual(["anet", 1, "tary orbit"]);
  });

  test("Enter cancels an unseen request before its answer can go to the judge", async () => {
    const { judge, calls } = decision(() => ({ type: "refusal" }));
    const writer = recorder({ "make it gr": "een" });
    const chat = await mountGhost({ judge, source: writer.source }, wordHistory("make it grey"));
    jest.useFakeTimers();
    type(chat, "make it gr");
    jest.advanceTimersByTime(350);
    key(chat, "Enter");
    await flush();
    const aborted = writer.calls[0]!.signal.aborted;
    chat.destroy();
    expect([aborted, calls.length]).toEqual([true, 0]);
  });

  test("without OpenRouter a BYOK judge leaves words instant", async () => {
    const chat = await mountGhost(
      { judge: "byok" },
      { ...wordHistory("fix messages and methods"), defaultSettings: { ghostText: true } },
    );
    type(chat, "fix me");
    const immediate = shown(chat);
    chat.destroy();
    expect(immediate).toBe("ssages");
  });

  test("without a writer, waits for the judge, abstains at the limit and cancels stale choices", async () => {
    let finish!: (answer: DecisionAnswer) => void;
    const { judge, calls, signals } = decision(() => new Promise<DecisionAnswer>((resolve) => (finish = resolve)));
    const chat = await mountGhost({ judge, debounceMs: 1 }, conversation("Reply with coral or cobalt."));
    await chat.send("choose copper");
    type(chat, "choose co");
    expect(shown(chat)).toBeNull();
    await until(() => calls.length === 1);
    finish({ type: "choice", choice: "copper", probabilities: { copper: 0.5 }, confidence: 1 });
    await flush();
    expect(shown(chat)).toBeNull();
    type(chat, "also co");
    await until(() => calls.length === 2);
    type(chat, "new co");
    expect(signals[1]?.aborted).toBe(true);
    finish({ type: "choice", choice: "copper", confidence: 1 });
    await flush();
    expect(shown(chat)).toBeNull();
    await until(() => calls.length === 3);
    finish({ type: "choice", choice: "cobalt", confidence: 0.8 });
    await until(() => shown(chat));
    expect(shown(chat)).toBe("balt");
    type(chat, "new cob");
    expect(shown(chat)).toBe("alt");
    key(chat, "Tab");
    expect(inputOf(chat).value).toBe("new cobalt");
    type(chat, "more co");
    await until(() => calls.length === 4);
    key(chat, "Escape");
    expect(signals[3]?.aborted).toBe(true);
    finish({ type: "choice", choice: "copper", confidence: 1 });
    await flush();
    expect(shown(chat)).toBeNull();
    chat.destroy();
  });

  test("a high limit can hide even a sure word; refusal and failure fall back to ordinary suggestions", async () => {
    let attempt = 0;
    const { judge, calls } = decision(() => {
      if (++attempt === 1) return { type: "choice", choice: "planet", confidence: 0.8 };
      if (attempt === 2) return { type: "refusal" };
      throw new Error("offline");
    });
    const chat = await mountGhost(
      {
        source: ({ text }) => (text.endsWith("br") ? "own again" : "anet again"),
        judge,
        judgeThreshold: 0.9,
        debounceMs: 1,
      },
      conversation("plasma bread"),
    );
    await chat.send("draw a planar view and draw a planar view");
    type(chat, "draw a pl");
    expect(shown(chat)).toBeNull();
    await until(() => calls.length === 1);
    await flush();
    expect(shown(chat)).toBeNull();
    type(chat, "draw a pla");
    await until(() => shown(chat));
    expect(shown(chat)).toBe("nar");
    type(chat, "draw a pl");
    expect(shown(chat)).toBeNull(); // cached abstention
    const debug = console.debug;
    console.debug = () => {};
    try {
      type(chat, "try br");
      await until(() => shown(chat));
      expect(shown(chat)).toBe("own again");
    } finally {
      console.debug = debug;
    }
    expect(calls).toHaveLength(3);
    chat.destroy();
  });

  test("the paid judge starts off and uses only the chat's OpenRouter connection", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const chat = await mountGhost(
      { judge: "byok", debounceMs: 1 },
      {
        ...wordHistory("fix messages and methods"),
        defaultSettings: { apiKey: "test-key" },
        fetch: async (url, init) => {
          if (!String(url).endsWith("/decisions")) return new NativeResponse('{"data":[]}');
          requests.push({ url: String(url), init: init! });
          return new NativeResponse(
            JSON.stringify({ answers: { next: { type: "choice", choice: "methods", confidence: 0.9 } } }),
          );
        },
      },
    );
    expect(chat.settings.ghostText).toBe(false);
    expect(chat.shadowRoot.querySelector(".ghost-hint")?.textContent).toContain("paid");
    chat.updateSettings({ ghostText: true, provider: "openai" });
    type(chat, "fix me");
    await until(() => shown(chat));
    expect(shown(chat)).toBe("ssages");
    expect(requests).toHaveLength(0);
    chat.updateSettings({ provider: "openrouter" });
    type(chat, "fix me");
    await until(() => shown(chat));
    expect(shown(chat)).toBe("thods");
    expect(requests).toHaveLength(1);
    const { url, init } = requests[0]!;
    expect(url).toBe("https://openrouter.ai/api/v1/decisions");
    expect(JSON.parse(String(init.body)).model).toBe("google/gemini-decision-2");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer test-key");
    chat.destroy();
  });
});

describe("ghost text: sources", () => {
  test("byok: a small request through the user's provider with a cheap model", async () => {
    const requests: { url: string; body: Record<string, unknown>; init: RequestInit }[] = [];
    const fetch: FetchLike = async (url, init) => {
      if (String(url).endsWith("/models")) return new NativeResponse(JSON.stringify({ data: [] }), { status: 200 });
      const body = JSON.parse(String(init?.body ?? "{}"));
      requests.push({ url: String(url), body, init: init ?? {} });
      return new NativeResponse(JSON.stringify({ choices: [{ message: { content: " box red\nmore" } }] }), {
        status: 200,
      });
    };
    const storage = memoryStorage({ "acp-web:chat:v1": JSON.stringify({ apiKey: "sk-or-test", ghostText: true }) });
    const chat = mountAcpChat(host(), { storage, fetch, ghost: { source: "byok", debounceMs: 10 } });
    await until(() => chat.shadowRoot.querySelector(".ghost-mirror"));
    expect(chat.shadowRoot.querySelector(".ghost-hint")?.textContent).toContain("paid");
    type(chat, "make the");
    await until(() => shown(chat));
    expect(shown(chat)).toBe(" box red");
    const ghostRequests = requests.filter((r) => r.body.stream === false);
    expect(ghostRequests).toHaveLength(1);
    const { url, body, init } = ghostRequests[0]!;
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(body.model).toBe("google/gemini-2.5-flash-lite");
    expect(body.max_tokens).toBe(24);
    expect(body.stop).toEqual(["\n"]);
    expect(body.temperature).toBe(0.2);
    expect(JSON.stringify(body.messages)).toContain("<typed>make the</typed>");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer sk-or-test");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    chat.destroy();
  });

  test("byok: ghost.model wins; other connection modes ask nothing", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetch: FetchLike = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new NativeResponse(JSON.stringify({ choices: [{ message: { content: " ok" } }] }), { status: 200 });
    };
    const storage = memoryStorage({
      "acp-web:chat:v1": JSON.stringify({
        mode: "http",
        httpUrl: "https://agent.example/acp",
        apiKey: "sk",
        ghostText: true,
      }),
    });
    const chat = mountAcpChat(host(), {
      storage,
      fetch,
      ghost: { source: "byok", debounceMs: 10, model: "my/model", maxTokens: 12 },
    });
    await until(() => chat.shadowRoot.querySelector(".ghost-mirror"));
    type(chat, "hello there");
    await new Promise((r) => setTimeout(r, 60));
    expect(bodies).toHaveLength(0);
    chat.updateSettings({ mode: "byok" });
    type(chat, "hello there!");
    await until(() => bodies.length === 1);
    expect(bodies[0]!.model).toBe("my/model");
    expect(bodies[0]!.max_tokens).toBe(12);
    chat.destroy();
  });

  test("byok: the setting starts off (paid requests) until the user or the page turns it on", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetch: FetchLike = async (url, init) => {
      if (String(url).endsWith("/models")) return new NativeResponse(JSON.stringify({ data: [] }), { status: 200 });
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.stream === false) bodies.push(body);
      return new NativeResponse(JSON.stringify({ choices: [{ message: { content: " ok" } }] }), { status: 200 });
    };
    const storage = memoryStorage({ "acp-web:chat:v1": JSON.stringify({ apiKey: "sk-or-test" }) });
    const chat = mountAcpChat(host(), {
      storage,
      storageKey: "acp-web:chat:v1",
      fetch,
      ghost: { source: "byok", debounceMs: 10 },
    });
    await until(() => chat.shadowRoot.querySelector(".ghost-toggle input"));
    const box = chat.shadowRoot.querySelector(".ghost-toggle input") as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(chat.settings.ghostText).toBe(false);
    type(chat, "hello there");
    await new Promise((r) => setTimeout(r, 60));
    expect(bodies).toHaveLength(0);
    box.checked = true;
    box.dispatchEvent(new Event("change"));
    expect(JSON.parse(storage.data.get("acp-web:chat:v1")!).ghostText).toBe(true);
    type(chat, "hello there!");
    await until(() => bodies.length === 1);
    chat.destroy();
    // A page can opt in for its users; function and builtin sources start on.
    const optIn = mountAcpChat(host(), {
      storage: memoryStorage(),
      ghost: { source: "byok" },
      defaultSettings: { ghostText: true },
    });
    expect(optIn.settings.ghostText).toBe(true);
    optIn.destroy();
    for (const source of ["builtin", () => null] as const) {
      const c = mountAcpChat(host(), { storage: memoryStorage(), ghost: { source } });
      expect(c.settings.ghostText).toBe(true);
      c.destroy();
    }
  });

  test("byok request shapes for Anthropic and Gemini", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetch: FetchLike = async (url, init) => {
      seen.push({ url: String(url), init: init ?? {} });
      return new NativeResponse(
        String(url).includes("anthropic")
          ? JSON.stringify({ content: [{ type: "text", text: " a" }] })
          : JSON.stringify({ candidates: [{ content: { parts: [{ text: " b" }] } }] }),
        { status: 200 },
      );
    };
    const ctx = {
      text: "hi",
      messages: [{ role: "user" as const, text: "earlier" }],
      signal: new AbortController().signal,
    };
    const a = await requestByokSuggestion(
      { api: "anthropic", baseUrl: "https://api.anthropic.com/v1", apiKey: "k", model: "claude-haiku-5-5", fetch },
      ctx,
      24,
    );
    expect(a).toBe(" a");
    const aBody = JSON.parse(String(seen[0]!.init.body));
    expect(seen[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(aBody).toMatchObject({ model: "claude-haiku-5-5", max_tokens: 24, thinking: { type: "disabled" } });
    expect(aBody.stop_sequences).toBeUndefined();
    expect((seen[0]!.init.headers as Record<string, string>)["x-api-key"]).toBe("k");
    const g = await requestByokSuggestion(
      {
        api: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "g",
        model: "gemini-2.5-flash-lite",
        fetch,
      },
      ctx,
      24,
    );
    expect(g).toBe(" b");
    expect(seen[1]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent",
    );
    expect(JSON.parse(String(seen[1]!.init.body)).generationConfig).toEqual({
      maxOutputTokens: 24,
      temperature: 0.2,
      stopSequences: ["\n"],
    });
    // OpenAI's own API: current models refuse `max_tokens` and `stop`, and must not think first.
    for (const model of ["gpt-6-luna", "gpt-4.1-mini"]) {
      const openAi = { api: "openai" as const, baseUrl: "https://api.openai.com/v1", apiKey: "k", model, fetch };
      await requestByokSuggestion(openAi, ctx, 24);
    }
    const [luna, older] = seen.slice(2).map(({ init }) => {
      const { messages: _, ...body } = JSON.parse(String(init.body));
      return body;
    });
    expect(luna).toEqual({
      model: "gpt-6-luna",
      max_completion_tokens: 24,
      reasoning_effort: "none",
      stream: false,
    });
    expect(older).toEqual({ model: "gpt-4.1-mini", max_tokens: 24, temperature: 0.2, stop: ["\n"], stream: false });
    // A rate limit is an error (no suggestion), not a crash.
    const limited: FetchLike = async () => new NativeResponse("slow down", { status: 429 });
    await expect(
      requestByokSuggestion({ api: "openai", baseUrl: "https://x/v1", apiKey: "", model: "m", fetch: limited }, ctx),
    ).rejects.toThrow("429");
  });

  test("builtin: absent or not downloaded means no suggestion; available uses the Prompt API", async () => {
    const debug = console.debug;
    console.debug = () => {};
    try {
      const ctx = { text: "hello", cursor: 5, messages: [], signal: new AbortController().signal };
      expect(builtinLanguageModel({})).toBeNull();
      expect(builtinLanguageModel(globalThis)).toBeNull();
      expect(await builtinGhostSource({})(ctx)).toBeNull();

      const created: unknown[] = [];
      const fake = (state: string) => ({
        LanguageModel: {
          availability: async () => state,
          create: async (opts: unknown) => {
            created.push(opts);
            const session = {
              clone: async () => session,
              prompt: async (input: string) => (input.includes("<typed>hello</typed>") ? " world\nignored" : ""),
              destroy() {},
            };
            return session;
          },
        },
      });
      expect(await builtinGhostSource(fake("downloadable"))(ctx)).toBeNull();
      expect(created).toHaveLength(0); // never starts a download by itself
      const source = builtinGhostSource(fake("available"));
      expect(await source(ctx)).toBe(" world\nignored");
      expect(cleanSuggestion("hello", " world\nignored")).toBe(" world");
      expect(JSON.stringify(created[0])).toContain('"role":"system"');
      source.dispose();
    } finally {
      console.debug = debug;
    }
  });

  test("cleanSuggestion and ghostPrompt", () => {
    expect(cleanSuggestion("hello", "hello world")).toBe(" world");
    expect(cleanSuggestion("hello ", " world")).toBe("world");
    expect(cleanSuggestion("hello", '" world"')).toBe(" world");
    expect(cleanSuggestion("hello", "\nnext line")).toBe("");
    expect(cleanSuggestion("hello", "   ")).toBe("");
    expect(cleanSuggestion("hello", null)).toBe("");
    const prompt = ghostPrompt("make it", [
      { role: "user", text: "hi" },
      { role: "assistant", text: "x".repeat(2000) + "the end" },
    ]);
    expect(prompt).toContain("User: hi");
    expect(prompt).toContain("Assistant: …");
    expect(prompt).toContain("the end");
    expect(prompt.length).toBeLessThan(800);
    expect(prompt.endsWith("<typed>make it</typed>")).toBe(true);
  });
});
