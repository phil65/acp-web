import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import type { AcpTransport, JsonRpcMessage } from "../src/index.js";
import type { AcpChat, AcpChatElement, AcpChatOptions } from "../src/ui/index.js";

GlobalRegistrator.register({ url: "https://demo.example/" });
afterAll(() => GlobalRegistrator.unregister());

const { createMemoryTransportPair } = await import("../src/index.js");
const { defineAcpChatElement, mountAcpChat } = await import("../src/ui/index.js");

const until = async (cond: () => unknown, ms = 3000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};
const settle = () => new Promise((r) => setTimeout(r, 50));

const chats: AcpChat[] = [];
const nativeOpen = window.open;
afterEach(() => {
  for (const chat of chats.splice(0)) chat.destroy();
  document.body.replaceChildren();
  window.open = nativeOpen;
});

/** A chat with an agent that only answers `initialize` and `session/new`. */
async function chatWith(options: AcpChatOptions = { debug: true }) {
  const agent = { side: null as unknown as AcpTransport, send: (_: object) => {}, received: [] as JsonRpcMessage[] };
  const createTransport = () => {
    const [client, side] = createMemoryTransportPair();
    agent.side = side;
    agent.send = (m) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
    side.onMessage((m) => {
      agent.received.push(m);
      const { id, method } = m as { id: number; method?: string };
      if (method === "initialize")
        agent.send({
          id,
          result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: { session: {} } },
        });
      if (method === "session/new") agent.send({ id, result: { sessionId: "s" } });
    });
    return client;
  };
  const element = document.createElement("div");
  document.body.append(element);
  const chat = mountAcpChat(element, {
    storage: null,
    modes: ["http"],
    defaultSettings: { httpUrl: "https://agent.example" },
    createTransport,
    ...options,
  });
  chats.push(chat);
  await chat.connect();
  const update = (u: object) => agent.send({ method: "session/update", params: { sessionId: "s", update: u } });
  return { chat, agent, update };
}

const logButton = (chat: AcpChat) =>
  Array.from(chat.shadowRoot.querySelectorAll<HTMLButtonElement>(".header button")).find(
    (b) => b.textContent === "Log",
  )!;
/** The log's view in `container`, once it is there. */
async function logIn(container: ParentNode) {
  const view = () => Array.from(container.children).find((el) => el.shadowRoot?.querySelector(".log-list"));
  await until(view);
  const root = view()!.shadowRoot!;
  const rows = () => Array.from(root.querySelectorAll<HTMLElement>(".entry")).filter((el) => !el.hidden);
  return {
    root,
    rows,
    texts: () => rows().map((el) => el.querySelector(".entry-what")!.textContent),
    button: (name: string) =>
      Array.from(root.querySelectorAll<HTMLButtonElement>(".log-bar button")).find((b) => b.textContent === name)!,
    filter: (text: string) => {
      const input = root.querySelector("input")!;
      input.value = text;
      input.dispatchEvent(new Event("input"));
    },
    open: async (row: HTMLElement) => {
      row.setAttribute("open", "");
      row.dispatchEvent(new Event("toggle"));
    },
  };
}
const inChat = (chat: AcpChat) => logIn(chat.shadowRoot.querySelector(".log")!);
const chunk = (text: string) => ({
  sessionUpdate: "agent_message_chunk",
  messageId: "m",
  content: { type: "text", text },
});

describe("without `debug`", () => {
  test("no button, and mountLog() says what is missing", async () => {
    const { chat } = await chatWith({});
    expect(logButton(chat).hidden).toBe(true);
    logButton(chat).click();
    expect(chat.shadowRoot.querySelector<HTMLElement>(".log")!.hidden).toBe(true);
    expect(() => chat.mountLog(document.body)).toThrow("`debug` option");
  });
});

describe("the log in the chat", () => {
  test("takes the place of the messages, from `initialize` on, and gives it back", async () => {
    const { chat } = await chatWith();
    const messages = chat.shadowRoot.querySelector<HTMLElement>(".messages")!;
    const button = logButton(chat);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    button.click();
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(messages.hidden).toBe(true);
    const log = await inChat(chat);
    expect(log.texts()).toEqual(["connect", "initialize", "session/new"]);
    expect(chat.shadowRoot.querySelector<HTMLElement>("form.composer")!.hidden).toBe(false);
    button.click();
    expect(messages.hidden).toBe(false);
    expect(messages.classList.contains("below-log")).toBe(false);
    expect(chat.shadowRoot.querySelector(".log")!.childElementCount).toBe(0);
  });

  test("toggled twice before its module is there: nothing shows", async () => {
    const { chat } = await chatWith();
    logButton(chat).click();
    logButton(chat).click();
    await settle();
    expect(chat.shadowRoot.querySelector(".log")!.childElementCount).toBe(0);
  });

  test("a permission request and an error still show, and can be answered", async () => {
    const { chat, agent } = await chatWith();
    logButton(chat).click();
    const log = await inChat(chat);
    const messages = chat.shadowRoot.querySelector<HTMLElement>(".messages")!;
    agent.send({
      id: 9,
      method: "session/request_permission",
      params: { sessionId: "s", title: "Delete it", options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }] },
    });
    await until(() => !messages.hidden);
    await until(() => log.texts().at(-1) === "session/request_permission Delete it");
    expect(log.rows().at(-1)!.querySelector(".entry-end")!.textContent).toBe("waiting");
    messages.querySelector<HTMLButtonElement>(".permission button.allow")!.click();
    expect(messages.hidden).toBe(true);
    await until(() => agent.received.some((m) => (m as { id?: number }).id === 9));
    await until(() => !log.rows().at(-1)!.classList.contains("waiting"));
    agent.side.close();
    await until(() => !messages.hidden);
    expect(messages.querySelector<HTMLElement>(".error")!.hidden).toBe(false);
    await until(() => log.texts().at(-1)!.startsWith("closed"));
    expect(log.rows().at(-1)!.classList.contains("failed")).toBe(true);
  });

  test("goes on over a new conversation", async () => {
    const { chat } = await chatWith();
    logButton(chat).click();
    const log = await inChat(chat);
    chat.newSession();
    await chat.connect();
    await until(() => log.rows().length === 7);
    expect(log.texts().slice(3)).toEqual(["closed", "connect", "initialize", "session/new"]);
  });
});

describe("the list", () => {
  test("opened: the messages as JSON; further chunks are added and the ones there stay", async () => {
    const { chat, update } = await chatWith();
    logButton(chat).click();
    const log = await inChat(chat);
    update(chunk("<img src=x onerror=alert(1)>"));
    update(chunk("a\u202eb"));
    await until(() => log.rows().at(-1)!.querySelector(".entry-end")!.textContent === "×2");
    const row = log.rows().at(-1)!;
    expect(row.querySelector("pre")).toBeNull();
    await log.open(row);
    const [first, second] = Array.from(row.querySelectorAll("pre"));
    expect(JSON.parse(first!.textContent!).params.update).toEqual(chunk("<img src=x onerror=alert(1)>"));
    expect(log.root.querySelector("img")).toBeNull();
    expect(second!.querySelector(".hidden-char")!.textContent).toBe("U+202E");
    update(chunk("c"));
    await until(() => row.querySelectorAll("pre").length === 3);
    expect(row.querySelector("pre")).toBe(first!);
    row.removeAttribute("open");
    row.dispatchEvent(new Event("toggle"));
    expect(row.querySelector("pre")).toBeNull();
  });

  test("long strings and lists show shortened, and in full on request", async () => {
    const { chat, update } = await chatWith();
    logButton(chat).click();
    const log = await inChat(chat);
    const rawOutput = { image: "A".repeat(5000), many: Array.from({ length: 20_000 }, (_, i) => i) };
    update({ sessionUpdate: "tool_call_update", toolCallId: "c", title: "Shot", status: "completed", rawOutput });
    await until(() => log.texts().at(-1) === "session/update tool_call_update Shot completed");
    const row = log.rows().at(-1)!;
    await log.open(row);
    const pre = row.querySelector("pre")!;
    expect(pre.textContent).toContain("4,700 more characters");
    expect(pre.textContent).toMatch(/… [\d,]+ more\n/);
    row.querySelector<HTMLButtonElement>(".entry-head button")!.click();
    expect(JSON.parse(pre.textContent!).params.update.rawOutput).toEqual(rawOutput);
  });

  test("filter: method, detail, JSON as it is shown; also what comes later", async () => {
    const { chat, update } = await chatWith();
    logButton(chat).click();
    const log = await inChat(chat);
    log.filter("INITIAL");
    expect(log.texts()).toEqual(["initialize"]);
    log.filter('"sessionId": "s"');
    expect(log.texts()).toEqual(["session/new"]);
    log.filter("(nothing");
    expect(log.rows()).toEqual([]);
    expect(log.root.querySelector(".log-empty")!.textContent).toBe("Nothing matches the filter.");
    log.filter("needle");
    update(chunk("hay"));
    update(chunk("needle"));
    update({ sessionUpdate: "state_update", state: "running" });
    await until(() => log.rows().length === 1);
    await until(() => log.root.querySelector(".log-count")!.textContent === "1 of 5");
    expect(log.rows()[0]!.querySelector(".entry-end")!.textContent).toBe("×2");
    log.filter(" ");
    expect(log.rows()).toHaveLength(5);
  });

  test("Copy copies what the filter shows, redacted; Clear empties it", async () => {
    const { chat, agent } = await chatWith();
    logButton(chat).click();
    const log = await inChat(chat);
    agent.send({ method: "_x/auth", params: { accessToken: "abc" } });
    await until(() => log.texts().includes("_x/auth"));
    let copied = "";
    const copy = (writeText: (text: string) => Promise<void>) => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      log.root.querySelectorAll<HTMLButtonElement>(".log-bar button")[0]!.click();
    };
    log.filter("_x/");
    copy(async (text) => void (copied = text));
    await until(() => log.button("Copied"));
    expect(JSON.parse(copied)).toMatchObject({
      direction: "received",
      message: { method: "_x/auth", params: { accessToken: "[redacted]" } },
    });
    copy(async () => {
      throw new Error("denied");
    });
    await until(() => log.button("Can't copy"));
    log.button("Clear").click();
    await until(() => log.root.querySelectorAll(".entry").length === 0);
    expect(log.root.querySelector(".log-empty")!.textContent).toContain("No messages yet");
  });

  test("one row is in the tab order; the arrow keys go to the others", async () => {
    const { chat } = await chatWith();
    logButton(chat).click();
    const log = await inChat(chat);
    const stops = () => Array.from(log.root.querySelectorAll<HTMLElement>("summary[tabindex='0']"));
    expect(stops()).toHaveLength(1);
    const key = (name: string) =>
      log.root.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: name, bubbles: true, composed: true, cancelable: true }),
      );
    stops()[0]!.focus();
    key("Home");
    expect(log.root.activeElement!.textContent).toContain("initialize");
    key("ArrowDown");
    expect(log.root.activeElement!.textContent).toContain("session/new");
    expect(stops()).toEqual([log.root.activeElement as HTMLElement]);
    log.filter("initialize");
    expect(stops()[0]!.textContent).toContain("initialize");
  });
});

describe("beside the chat", () => {
  test("mountLog(): the same log in an element of the page, until it is removed", async () => {
    const { chat, update } = await chatWith();
    const element = document.createElement("div");
    element.append("mine");
    document.body.append(element);
    chat.element.style.setProperty("--acp-chat-accent", "rebeccapurple");
    const remove = chat.mountLog(element);
    logButton(chat).click();
    const [beside, inside] = [await logIn(element), await inChat(chat)];
    expect((beside.root.host as HTMLElement).style.getPropertyValue("--acp-chat-accent")).toBe("rebeccapurple");
    expect(beside.button("↗").hidden).toBe(true);
    update({ sessionUpdate: "state_update", state: "running" });
    await until(() => beside.rows().length === 4 && inside.rows().length === 4);
    remove();
    remove();
    expect(element.textContent).toBe("mine");
    const early = chat.mountLog(element);
    early();
    chat.mountLog(element);
    await logIn(element);
    expect(element.childElementCount).toBe(1);
    chat.destroy();
    expect(element.textContent).toBe("mine");
    expect(chat.mountLog(element)).toBeFunction();
    await settle();
    expect(element.childElementCount).toBe(0);
  });

  /** A window as far as the log needs one: its own document, and what the browser does when it closes. */
  function fakeWindow() {
    const doc = document.implementation.createHTMLDocument("");
    const events = new EventTarget();
    const win = {
      closed: false,
      focused: 0,
      document: doc,
      navigator,
      requestAnimationFrame: (f: () => void) => setTimeout(f, 1),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
      addEventListener: events.addEventListener.bind(events),
      focus: () => win.focused++,
      close: () => {
        if (win.closed) return;
        win.closed = true;
        events.dispatchEvent(new Event("pagehide"));
      },
    };
    Object.defineProperty(doc, "defaultView", { value: win });
    return win;
  }

  test("↗ opens a window, and the chat shows its messages again; both are live", async () => {
    const { chat, update } = await chatWith({ debug: true, title: "Box", theme: "dark" });
    const wins: ReturnType<typeof fakeWindow>[] = [];
    window.open = (() => {
      wins.push(fakeWindow());
      return wins.at(-1);
    }) as unknown as typeof window.open;
    logButton(chat).click();
    (await inChat(chat)).button("↗").click();
    expect(logButton(chat).getAttribute("aria-pressed")).toBe("false");
    const [win] = wins;
    expect(win!.document.title).toBe("Box: ACP messages");
    const log = await logIn(win!.document.body);
    expect((log.root.host as HTMLElement).dataset.theme).toBe("dark");
    expect(log.button("↗").hidden).toBe(true);
    update({ sessionUpdate: "state_update", state: "running" });
    await until(() => log.rows().length === 4);
    // Once more: the same window.
    logButton(chat).click();
    (await inChat(chat)).button("↗").click();
    expect(wins).toHaveLength(1);
    expect(win!.focused).toBe(1);
    // Closed by the user: its view ends, and the next one is a new window.
    win!.close();
    expect(win!.document.body.childElementCount).toBe(0);
    logButton(chat).click();
    (await inChat(chat)).button("↗").click();
    expect(wins).toHaveLength(2);
    window.dispatchEvent(new Event("pagehide"));
    expect(wins[1]!.closed).toBe(true);
    logButton(chat).click();
    (await inChat(chat)).button("↗").click();
    chat.destroy();
    expect(wins[2]!.closed).toBe(true);
  });

  test("a blocked window: the log stays and says so", async () => {
    const { chat } = await chatWith();
    window.open = () => null;
    logButton(chat).click();
    const log = await inChat(chat);
    log.button("↗").click();
    const note = log.root.querySelector<HTMLElement>(".log-note")!;
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("allow pop-ups");
    expect(logButton(chat).getAttribute("aria-pressed")).toBe("true");
  });
});

test("<acp-chat debug>", () => {
  defineAcpChatElement();
  const el = document.createElement("acp-chat") as AcpChatElement;
  el.options = { storage: null, modes: ["http"] };
  el.setAttribute("debug", "");
  document.body.append(el);
  expect(logButton(el.chat!).hidden).toBe(false);
});
