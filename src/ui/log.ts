/**
 * The view of a `MessageLog`: the raw ACP messages as a list, with their JSON on a click. The chat
 * shows it with its `debug` option, in the place of the messages, in an element of the page
 * (`chat.mountLog`) or in a window of its own, and loads this module when it does.
 *
 * What the messages hold is untrusted: it is only ever set as text, with hidden characters marked.
 */
import type { LogDirection, LogEntry, LoggedMessage, MessageLog } from "../message-log.js";
import { followEnd, h } from "./dom.js";
import { CHAT_CSS } from "./styles.js";
import { visibleText } from "./visible.js";

const LOG_CSS = `
:host { flex: 1; height: 100%; container-type: inline-size; }

.log-bar {
  display: flex; align-items: center; gap: 6px; padding: 6px 10px 6px 14px; font-size: 0.92em;
  border-bottom: 1px solid var(--_border); background: var(--_surface);
}
.log-bar input {
  flex: 1; min-width: 0; padding: 3px 8px; border-radius: 7px;
  background: var(--_field); border: 1px solid var(--_border); color: var(--_text);
}
.log-bar button { padding: 3px 9px; }
.log-count { color: var(--_muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.log-note { padding: 6px 14px; font-size: 0.92em; color: var(--_warn); border-bottom: 1px solid var(--_border); }
.log-empty { padding: 32px 20px; text-align: center; font: var(--_size) / 1.5 var(--_font); color: var(--_muted); text-wrap: balance; }

.log-list {
  flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
  font: 11.5px/1.5 var(--_mono); font-variant-numeric: tabular-nums;
}
/* What is out of sight is not laid out. */
.entry {
  content-visibility: auto; contain-intrinsic-size: auto 26px;
  border-bottom: 1px solid color-mix(in srgb, var(--_border) 55%, transparent);
}
.entry > summary, .entry.connection {
  display: flex; align-items: baseline; gap: 8px; padding: 4px 14px; list-style: none;
}
.entry > summary { cursor: pointer; }
.entry > summary::-webkit-details-marker { display: none; }
.entry > summary:hover { background: var(--_surface); }
.entry > summary:focus-visible { outline-offset: -2px; }
.entry[open] > summary {
  position: sticky; top: 0; z-index: 1; background: var(--_surface);
  border-bottom: 1px solid color-mix(in srgb, var(--_border) 55%, transparent);
}
.entry-time { flex-shrink: 0; color: var(--_muted); }
.entry-direction { flex-shrink: 0; color: var(--_ok); }
.entry-direction.sent { color: var(--_accent); }
.entry-what { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.entry-detail { color: var(--_muted); }
.entry-end { flex-shrink: 0; color: var(--_muted); }
.entry.waiting .entry-end { color: var(--_warn); }
/* Most rows are updates: what kind says more than the method. */
.entry.update .entry-method { color: var(--_muted); }
.entry.update .entry-detail { color: inherit; }
.entry.failed .entry-what > *, .entry.failed .entry-end { color: var(--_danger); }
.entry.connection { color: var(--_muted); background: var(--_surface); }

.entry-message {
  content-visibility: auto; contain-intrinsic-size: auto 260px;
  padding: 6px 14px 8px; background: var(--_code-bg);
}
.entry-message + .entry-message { border-top: 1px dashed var(--_border); }
.entry-head { display: flex; align-items: baseline; gap: 8px; color: var(--_muted); }
.entry-message pre {
  margin: 2px 0 0; font: inherit; direction: ltr; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 2;
}
.json-key { color: var(--_link); }
.json-string { unicode-bidi: isolate; }
.json-other { color: var(--_warn); }
.json-cut { color: var(--_muted); font-style: italic; }

@container (max-width: 480px) {
  .log-count, .entry-ms, .entry.update .entry-method { display: none; }
}
@container (max-width: 340px) {
  .log-bar, .entry > summary, .entry.connection { padding-left: 10px; padding-right: 10px; gap: 6px; }
  .entry-hour { display: none; }
}
`;

/** Longer strings (images, files) show shortened at first. */
const STRING_CHARS = 1000;
const STRING_START = 300;
/** A message shows about this many characters at first. */
const MESSAGE_CHARS = 40_000;

const ARROW: Record<LogDirection, string> = { sent: "→", received: "←" };

function timeEl(at: number): HTMLElement {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return h(
    "span",
    { class: "entry-time", title: d.toLocaleString() },
    h("span", { class: "entry-hour", text: `${two(d.getHours())}:` }),
    `${two(d.getMinutes())}:${two(d.getSeconds())}`,
    h("span", { class: "entry-ms", text: `.${String(d.getMilliseconds()).padStart(3, "0")}` }),
  );
}

const directionEl = (direction: LogDirection) =>
  h("span", {
    class: `entry-direction ${direction}`,
    role: "img",
    "aria-label": direction,
    title: direction === "sent" ? "Sent to the agent" : "Received from the agent",
    text: ARROW[direction],
  });

const duration = (ms: number) =>
  ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;

const size = (chars: number) =>
  chars < 1000 ? `${chars} B` : chars < 1e6 ? `${(chars / 1000).toFixed(1)} KB` : `${(chars / 1e6).toFixed(1)} MB`;

/** `json` formatted and coloured; `cut` when something was left out (never with `all`). */
function formatJson(json: string, all: boolean): { content: DocumentFragment; cut: boolean } {
  const content = document.createDocumentFragment();
  let plain = "";
  let chars = 0;
  let cut = false;
  const add = (name: string, node: Node | string) => {
    if (plain) content.append(plain);
    plain = "";
    content.append(h("span", { class: name }, node));
  };
  const string = (text: string, name: string) => {
    const short = !all && text.length > STRING_CHARS;
    const shown = JSON.stringify(short ? text.slice(0, STRING_START) : text);
    chars += shown.length;
    add(name, visibleText(shown));
    if (!short) return;
    cut = true;
    add("json-cut", ` … ${(text.length - STRING_START).toLocaleString("en")} more characters`);
  };
  const write = (value: unknown, indent: string) => {
    if (typeof value === "string") return string(value, "json-string");
    if (typeof value !== "object" || value === null) {
      chars += 5;
      return add("json-other", String(value));
    }
    const isArray = Array.isArray(value);
    const items = Object.entries(value);
    plain += isArray ? "[" : "{";
    const inner = `${indent}  `;
    for (const [i, [key, item]] of items.entries()) {
      plain += `${i ? "," : ""}\n${inner}`;
      if (!all && chars > MESSAGE_CHARS) {
        cut = true;
        add("json-cut", `… ${(items.length - i).toLocaleString("en")} more`);
        break;
      }
      if (!isArray) {
        string(key, "json-key");
        plain += ": ";
      }
      write(item, inner);
    }
    plain += `${items.length ? `\n${indent}` : ""}${isArray ? "]" : "}"}`;
  };
  try {
    write(JSON.parse(json), "");
    content.append(plain);
  } catch {
    content.replaceChildren(visibleText(json)); // nested too deep
  }
  return { content, cut };
}

function messageEl({ at, direction, json }: LoggedMessage): HTMLElement {
  const pre = h("pre");
  const { content, cut } = formatJson(json, false);
  pre.append(content);
  const all = h("button", {
    type: "button",
    class: "link",
    text: "Show all",
    hidden: !cut,
    onclick: () => {
      pre.replaceChildren(formatJson(json, true).content);
      all.remove();
    },
  });
  const head = h("div", { class: "entry-head" }, directionEl(direction), timeEl(at), size(json.length), all);
  return h("div", { class: "entry-message" }, head, pre);
}

/** The entry in the list; `update` after it changed. */
class Row {
  readonly el: HTMLElement;
  /** What opens the row; the entry of a connection has no message to open. */
  readonly summary: HTMLElement | null = null;
  readonly #entry: LogEntry;
  readonly #what = h("span", { class: "entry-what" });
  readonly #end = h("span", { class: "entry-end" });
  /** The messages in the opened row. */
  #shown: { message: LoggedMessage; el: HTMLElement }[] = [];
  #seen = "";

  constructor(entry: LogEntry) {
    this.#entry = entry;
    if (entry.direction) {
      this.summary = h(
        "summary",
        { tabindex: "-1" },
        timeEl(entry.at),
        directionEl(entry.direction),
        this.#what,
        this.#end,
      );
      this.el = h("details", { class: "entry" }, this.summary);
    } else {
      this.el = h("div", { class: "entry connection" }, timeEl(entry.at), "·", this.#what);
    }
    this.update();
  }

  /** Shows what changed; `false` when nothing did. */
  update(): boolean {
    const { method, detail, messages, open, ms, error } = this.#entry;
    const seen = [messages[0]?.id, messages.at(-1)?.id, open, error].join();
    if (seen === this.#seen) return false;
    this.#seen = seen;
    this.el.classList.toggle("failed", error !== undefined);
    this.el.classList.toggle("update", method === "session/update" && detail !== "");
    this.el.classList.toggle("waiting", open === true);
    const parts = [h("span", { class: "entry-method" }, visibleText(method))];
    if (detail) parts.push(h("span", { class: "entry-detail" }, visibleText(` ${detail}`)));
    if (error) parts.push(h("span", { class: "entry-detail" }, visibleText(` · ${error}`)));
    this.#what.replaceChildren(...parts);
    this.#what.title = this.#what.textContent;
    const unanswered = error === undefined ? "no answer" : "";
    this.#end.textContent =
      open === undefined
        ? messages.length > 1
          ? `×${messages.length}`
          : ""
        : open
          ? "waiting"
          : ms === undefined
            ? unanswered
            : duration(ms);
    this.fill();
    return true;
  }

  /** The messages of an opened row. The ones that are there stay as they are: the user may be selecting text. */
  fill(): void {
    if (!this.el.hasAttribute("open")) {
      for (const { el } of this.#shown.splice(0)) el.remove();
      return;
    }
    const { messages } = this.#entry;
    while (this.#shown[0] && this.#shown[0].message !== messages[0]) this.#shown.shift()!.el.remove();
    const added = messages.slice(this.#shown.length).map((message) => ({ message, el: messageEl(message) }));
    this.#shown.push(...added);
    this.el.append(...added.map(({ el }) => el));
  }

  matches(filter: RegExp | null): boolean {
    if (!filter) return true;
    const { method, detail, error, messages } = this.#entry;
    return filter.test([method, detail, error].join(" ")) || messages.some(({ json }) => filter.test(json));
  }

  get entry(): LogEntry {
    return this.#entry;
  }
}

/** The text as it is; its spaces match any or none, as the JSON shown has more of them than the message. */
function filterFor(text: string): RegExp | null {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  return new RegExp(words.map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("\\s*"), "i");
}

/** The chat's `--acp-chat-*` properties, where `el` does not inherit the same ones. */
function copyLook(chat: HTMLElement, el: HTMLElement): void {
  el.dataset.theme = chat.dataset.theme ?? "auto";
  const from = getComputedStyle(chat);
  const to = getComputedStyle(el);
  for (const name of new Set(CHAT_CSS.match(/--acp-chat-[\w-]+/g))) {
    const value = from.getPropertyValue(name);
    if (value && value !== to.getPropertyValue(name)) el.style.setProperty(name, value);
  }
}

export interface LogViewOptions {
  /** The chat's element: the log looks like it. */
  chat: HTMLElement;
  /** Shows the log in a window of its own; `false` when the browser blocked that. Without it there is no button. */
  popOut?: () => boolean;
}

/** Shows `log` in `container` (of this page or of another window of it); returns its removal. */
export function mountLogView(container: HTMLElement, log: MessageLog, { chat, popOut }: LogViewOptions): () => void {
  const view = (container.ownerDocument.defaultView ?? window) as Window & typeof globalThis;
  const filterInput = h("input", {
    type: "search",
    placeholder: "Filter",
    "aria-label": "Filter the log",
    title: "Method, detail or JSON",
    spellcheck: "false",
  });
  const countEl = h("span", { class: "log-count" });
  const copyBtn = h("button", {
    type: "button",
    text: "Copy",
    title: "Copy what the filter shows as JSON lines, without the values of known credential fields",
  });
  const clearBtn = h("button", { type: "button", text: "Clear", title: "Empty the log" });
  const popOutBtn = h("button", {
    type: "button",
    text: "↗",
    title: "Open the log in its own window",
    "aria-label": "Open the log in its own window",
    hidden: !popOut,
  });
  const noteEl = h("div", { class: "log-note", role: "alert", hidden: true });
  const emptyEl = h("div", { class: "log-empty" });
  const list = h("div", { class: "log-list", role: "group", "aria-label": "ACP messages" }, emptyEl);
  const bar = h("div", { class: "log-bar" }, filterInput, countEl, copyBtn, clearBtn, popOutBtn);
  const host = h("div");
  host.attachShadow({ mode: "open" }).append(h("style", { text: CHAT_CSS + LOG_CSS }), bar, noteEl, list);
  container.append(host);
  copyLook(chat, host);

  /** By the id of the entry, in the order of the log. */
  const rows = new Map<number, Row>();
  let filter: RegExp | null = null;
  let frame = 0;
  let disposed = false;
  /** The row Tab goes to; the arrow keys go through the others. */
  let current: HTMLElement | null = null;

  const isShown = (row: Row) => !row.el.hidden;
  const summaries = () => [...rows.values()].filter((row) => row.summary && isShown(row)).map((row) => row.summary!);
  const setCurrent = (summary: HTMLElement | null) => {
    current?.setAttribute("tabindex", "-1");
    current = summary;
    current?.setAttribute("tabindex", "0");
  };

  const update = () => {
    frame = 0;
    follower.follow(draw);
  };
  const draw = () => {
    const { entries } = log;
    // Entries only go from the front, and ids count up.
    const first = entries[0]?.id ?? Infinity;
    for (const [id, row] of rows) {
      if (id >= first) break;
      row.el.remove();
      rows.delete(id);
    }
    const added: HTMLElement[] = [];
    for (const entry of entries) {
      let row = rows.get(entry.id);
      if (row && !row.update()) continue;
      if (!row) {
        row = new Row(entry);
        rows.set(entry.id, row);
        added.push(row.el);
      }
      row.el.hidden = !row.matches(filter);
    }
    list.append(...added);
    status();
  };

  const status = () => {
    const all = rows.size;
    const shown = filter ? [...rows.values()].filter(isShown).length : all;
    countEl.textContent = shown === all ? `${all}` : `${shown} of ${all}`;
    countEl.title = `${countEl.textContent} entries`;
    emptyEl.hidden = shown > 0;
    emptyEl.textContent = all
      ? "Nothing matches the filter."
      : "No messages yet: they show as soon as the chat connects.";
    copyBtn.disabled = shown === 0;
    clearBtn.disabled = all === 0;
    if (!current?.isConnected || current.closest("[hidden]")) setCurrent(summaries().at(-1) ?? null);
  };

  // Before `followEnd`, which looks at the height of what was opened.
  list.addEventListener(
    "toggle",
    (e) => {
      for (const row of rows.values()) if (row.el === e.target) row.fill();
    },
    true,
  );
  const follower = followEnd(list, view);
  list.addEventListener("focusin", (e) => {
    const summary = (e.target as Element).closest("summary");
    if (summary) setCurrent(summary);
  });
  list.addEventListener("keydown", (e) => {
    if ((e.target as Element).tagName !== "SUMMARY") return;
    const all = summaries();
    const at = all.indexOf(e.target as HTMLElement);
    const to = { ArrowUp: at - 1, ArrowDown: at + 1, Home: 0, End: all.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    all[to]?.focus();
  });

  filterInput.addEventListener("input", () => {
    filter = filterFor(filterInput.value);
    follower.follow(() => {
      for (const row of rows.values()) row.el.hidden = !row.matches(filter);
      status();
    });
  });
  copyBtn.addEventListener("click", async () => {
    const shown = [...rows.values()].filter(isShown).map((row) => row.entry);
    try {
      await view.navigator.clipboard.writeText(log.toJsonLines(shown));
      copyBtn.textContent = "Copied";
    } catch {
      copyBtn.textContent = "Can't copy"; // no permission, or a page without HTTPS
    }
    setTimeout(() => (copyBtn.textContent = "Copy"), 1500);
  });
  clearBtn.addEventListener("click", () => log.clear());
  popOutBtn.addEventListener("click", () => {
    if (popOut?.()) return;
    noteEl.textContent = "The browser blocked the window: allow pop-ups for this page.";
    noteEl.hidden = false;
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    view.cancelAnimationFrame(frame);
    follower.disconnect();
    host.remove();
  };
  const unsubscribe = log.subscribe(() => {
    if (view.closed) dispose();
    else frame ||= view.requestAnimationFrame(update);
  });
  update();
  return dispose;
}

/**
 * Shows `log` in a new browser window, until that is closed, by `close` too, or this page goes away;
 * `null` when the browser blocked it (it wants a click).
 */
export function openLogWindow(
  log: MessageLog,
  chat: HTMLElement,
  title: string,
): { win: Window; close: () => void } | null {
  const win = window.open("", "", "popup,width=760,height=820");
  if (!win) return null;
  const { document: doc } = win;
  doc.title = title;
  doc.documentElement.lang = "en";
  doc.body.style.cssText = "margin: 0; height: 100vh";
  const removeView = mountLogView(doc.body, log, { chat });
  const close = () => {
    window.removeEventListener("pagehide", close);
    removeView();
    win.close();
  };
  window.addEventListener("pagehide", close);
  // Closed, or loaded again, which leaves it empty.
  win.addEventListener("pagehide", close);
  return { win, close };
}
