/**
 * `acp-web/ui/ghost` — ghost-text autocomplete for the chat's composer: grey text continuing what
 * the user types, from earlier words, a BYOK request, the browser or your own function.
 * Tab accepts it, Ctrl/Cmd+→ the next word; nothing is ever sent by itself.
 *
 * The chat imports this module only when its `ghost` option is set; nothing of it is in the
 * default bundle. If a model is unavailable, local words still work.
 */

import type { DecisionProvider } from "../decisions.js";
import { isOpenAiUrl } from "../models.js";
import type { FetchLike } from "../protocol.js";
import { isOpenRouterUrl } from "../quota.js";
import { ghostWords, wordEnd, type WordGuess } from "./ghost-words.js";
import type { SettingsStorage } from "./settings.js";

/** A turn of the conversation, as context for a suggestion. */
export interface GhostMessage {
  role: "user" | "assistant";
  text: string;
}

/** What a suggestion source gets. */
export interface GhostContext {
  /** The composer's text (the caret is at its end). */
  text: string;
  /** Caret position: always `text.length` today. */
  cursor: number;
  /** The last few turns, oldest first. */
  messages: GhostMessage[];
  /** Aborted when the user types on (or the suggestion is no longer wanted). */
  signal: AbortSignal;
}

/**
 * A suggestion source: the text that continues `ctx.text` (appended as is), `""` for none, or
 * `null` when it can't suggest right now (unavailable; not cached). A rejection counts as no
 * suggestion and is logged with `console.debug`.
 */
export type GhostSource = (ctx: GhostContext) => Promise<string | null | undefined> | string | null | undefined;

/** The chat's `ghost` option. */
export interface GhostOptions {
  /**
   * `"words"` (default): only finish words from earlier prompts and the last reply, on this device.
   * `"byok"`: a small extra request through the BYOK provider of the chat's settings (BYOK
   * connection only; a paid request). `"builtin"`: the browser's built-in model (Chrome's Prompt
   * API, Gemini Nano), on the device, when it is there and downloaded. Or your own function.
   */
  source?: "words" | "byok" | "builtin" | GhostSource;
  /** Choose a word after the pause. "byok" asks Gemini Decision with the chat's OpenRouter key. */
  judge?: DecisionProvider | "byok";
  /** Show the judge's choice only above this probability. Default 0.5. */
  judgeThreshold?: number;
  /** Pause in typing before a suggestion is asked for, in ms. Default 350. */
  debounceMs?: number;
  /** Characters before a request. Default 3 with a writer, 2 without. Local words start at two letters. */
  minChars?: number;
  /** Most tokens of a suggestion (`"byok"`). Default 24. */
  maxTokens?: number;
  /**
   * Model of the `"byok"` requests. Default: the preset's `ghostModel`, else a small fast model
   * of the provider (`DEFAULT_GHOST_MODELS`), else the chat's own model (Ollama, custom URLs).
   */
  model?: string;
}

/** Small fast models for `"byok"` suggestions, by provider preset id. */
export const DEFAULT_GHOST_MODELS: Record<string, string> = {
  openrouter: "google/gemini-2.5-flash-lite",
  openai: "gpt-6-luna",
  anthropic: "claude-haiku-5-5",
  gemini: "gemini-3.5-flash-lite",
};

/** The BYOK connection of the chat's settings, for `"byok"` suggestions. */
export interface GhostByokConnection {
  /** Wire protocol. */
  api: "openai" | "anthropic" | "gemini";
  baseUrl: string;
  apiKey: string;
  model: string;
  headers?: Record<string, string>;
  fetch?: FetchLike;
}

const SYSTEM_PROMPT = [
  "You are the autocomplete of a chat input: you continue the message the user is typing.",
  "You get the recent conversation and the unfinished message between <typed> tags.",
  "Reply with only the text that comes next: a few words, at most the rest of the sentence, on one line.",
  "Your reply is appended to the typed text exactly as it is: start with a space when a new word begins,",
  "with no space when you finish the last word. Don't repeat the typed text, don't answer the message,",
  "no quotes, no explanations. If nothing fits, reply with nothing.",
].join(" ");

const MAX_CONTEXT_MESSAGES = 6;
const MAX_CONTEXT_CHARS = 600;
const MAX_SUGGESTION_CHARS = 200;

/** The user turn of a suggestion request: the last turns and the unfinished message. */
export function ghostPrompt(text: string, messages: readonly GhostMessage[]): string {
  const turns = messages
    .filter((m) => m.text.trim())
    .slice(-MAX_CONTEXT_MESSAGES)
    .map((m) => {
      const t = m.text.trim();
      const short =
        t.length <= MAX_CONTEXT_CHARS
          ? t
          : m.role === "assistant"
            ? `…${t.slice(-MAX_CONTEXT_CHARS)}`
            : `${t.slice(0, MAX_CONTEXT_CHARS)}…`;
      return `${m.role === "user" ? "User" : "Assistant"}: ${short}`;
    });
  const head = turns.length ? `Conversation so far:\n${turns.join("\n")}\n\n` : "";
  return `${head}Unfinished message:\n<typed>${text}</typed>`;
}

/**
 * A model's reply as a continuation of `text`: its first line, without an echo of the typed text,
 * tags or quotes; `""` when nothing is left.
 */
export function cleanSuggestion(text: string, raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  let s = raw.replace(/\r/g, "").split("\n")[0] ?? "";
  s = s.replace(/<\/?typed>/g, "");
  if (text && s.startsWith(text)) s = s.slice(text.length);
  else if (text.trim() && s.trimStart().startsWith(text.trim())) s = s.trimStart().slice(text.trim().length);
  if (/^(["'`]).*\1$/.test(s.trim()) && s.trim().length > 1) s = s.trim().slice(1, -1);
  if (/\s$/.test(text)) s = s.trimStart();
  s = s.trimEnd();
  if (s.length > MAX_SUGGESTION_CHARS) s = s.slice(0, MAX_SUGGESTION_CHARS);
  return s.trim() ? s : "";
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw Object.assign(new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`), { status: res.status });
  }
  return (await res.json()) as Record<string, unknown>;
}

/** One non-streamed completion request for a suggestion; returns the model's raw text. */
export async function requestByokSuggestion(
  conn: GhostByokConnection,
  ctx: { text: string; messages: readonly GhostMessage[]; signal: AbortSignal },
  maxTokens = 24,
): Promise<string> {
  const doFetch: FetchLike = conn.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const user = ghostPrompt(ctx.text, ctx.messages);
  const base = conn.baseUrl.replace(/\/+$/, "");
  const apiKey = conn.apiKey.trim() || "no-key";
  if (conn.api === "anthropic") {
    const data = await readJson(
      await doFetch(`${base}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
          ...conn.headers,
        },
        // No stop sequence: the API refuses whitespace-only ones; the first line is kept instead.
        // Thinking off: a 24-token budget is for the answer (current Haiku thinks by default).
        body: JSON.stringify({
          model: conn.model,
          max_tokens: maxTokens,
          system: SYSTEM_PROMPT,
          messages: [{ role: "user", content: user }],
          thinking: { type: "disabled" },
        }),
        signal: ctx.signal,
      }),
    );
    const blocks = Array.isArray(data.content) ? (data.content as { type?: string; text?: string }[]) : [];
    return blocks
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("");
  }
  if (conn.api === "gemini") {
    const model = encodeURIComponent(conn.model.replace(/^models\//, ""));
    const data = await readJson(
      await doFetch(`${base}/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey, ...conn.headers },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.2, stopSequences: ["\n"] },
        }),
        signal: ctx.signal,
      }),
    );
    const candidates = Array.isArray(data.candidates)
      ? (data.candidates as { content?: { parts?: { text?: string }[] } }[])
      : [];
    return (candidates[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("");
  }
  // OpenAI's current models think by default and refuse the older parameters. Only the first line
  // of the answer is used, with or without `stop`.
  const limits =
    isOpenAiUrl(base) && !/^gpt-[34]/.test(conn.model)
      ? { max_completion_tokens: maxTokens, reasoning_effort: "none" }
      : { max_tokens: maxTokens, temperature: 0.2, stop: ["\n"] };
  const data = await readJson(
    await doFetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, ...conn.headers },
      body: JSON.stringify({
        model: conn.model,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: user },
        ],
        ...limits,
        stream: false,
      }),
      signal: ctx.signal,
    }),
  );
  const choices = Array.isArray(data.choices) ? (data.choices as { message?: { content?: unknown } }[]) : [];
  const content = choices[0]?.message?.content;
  return typeof content === "string" ? content : "";
}

/**
 * The `"byok"` source: a request through `connection()` (the chat's BYOK settings; `null` when it
 * has none, e.g. in bridge mode: no suggestion). After a rate limit (429) it pauses for 30 s.
 */
export function byokGhostSource(connection: () => GhostByokConnection | null, maxTokens = 24): GhostSource {
  let pausedUntil = 0;
  return async (ctx) => {
    const conn = connection();
    if (!conn || Date.now() < pausedUntil) return null;
    try {
      return await requestByokSuggestion(conn, ctx, maxTokens);
    } catch (err) {
      if ((err as { status?: number }).status === 429) pausedUntil = Date.now() + 30_000;
      throw err;
    }
  };
}

// ----- Chrome's built-in model (Prompt API) --------------------------------------------------

interface BuiltinSession {
  prompt(input: string, options?: { signal?: AbortSignal }): Promise<string>;
  promptStreaming?(input: string, options?: { signal?: AbortSignal }): ReadableStream<string>;
  clone(options?: { signal?: AbortSignal }): Promise<BuiltinSession>;
  destroy(): void;
}

interface BuiltinModel {
  availability(options?: Record<string, unknown>): Promise<string>;
  create(options?: Record<string, unknown>): Promise<BuiltinSession>;
}

/** Chrome's `LanguageModel` (Prompt API), when the browser has it. */
export function builtinLanguageModel(scope: unknown = globalThis): BuiltinModel | null {
  const lm = (scope as { LanguageModel?: Partial<BuiltinModel> } | null)?.LanguageModel;
  return lm && typeof lm.availability === "function" && typeof lm.create === "function" ? (lm as BuiltinModel) : null;
}

const BUILTIN_LANGUAGES = ["en", "ja", "es", "de", "fr"];

/**
 * The `"builtin"` source: Chrome's Prompt API (`LanguageModel`, Gemini Nano), on the device. Used
 * only when `availability()` says `"available"`; a model that still has to be downloaded is not
 * downloaded from here (several GB): until it is, and in other browsers, there are no
 * suggestions. The availability is checked again after a minute.
 */
export function builtinGhostSource(scope: unknown = globalThis): GhostSource & { dispose(): void } {
  let session: Promise<BuiltinSession | null> | null = null;
  let checkedAt = 0;
  let logged = "";
  const lang = (() => {
    const l = typeof navigator === "object" ? navigator.language?.slice(0, 2).toLowerCase() : "";
    return l && BUILTIN_LANGUAGES.includes(l) ? l : "en";
  })();
  const io = {
    expectedInputs: [{ type: "text", languages: [lang] }],
    expectedOutputs: [{ type: "text", languages: [lang] }],
  };
  const open = async (): Promise<BuiltinSession | null> => {
    const lm = builtinLanguageModel(scope);
    const state = lm ? await lm.availability(io) : "absent";
    if (state !== "available" || !lm) {
      if (logged !== state) console.debug(`acp-web ghost: built-in model ${state}, no suggestions`);
      logged = state;
      return null;
    }
    return lm.create({ ...io, initialPrompts: [{ role: "system", content: SYSTEM_PROMPT }] });
  };
  const source = async (ctx: GhostContext): Promise<string | null> => {
    if (!session || (Date.now() - checkedAt > 60_000 && !(await session))) {
      checkedAt = Date.now();
      session = open().catch((err) => {
        console.debug("acp-web ghost: built-in model failed to start", err);
        return null;
      });
    }
    const base = await session;
    if (!base || ctx.signal.aborted) return null;
    // A clone per suggestion: the system prompt stays, earlier suggestions don't pile up.
    const s = await base.clone({ signal: ctx.signal });
    try {
      const input = ghostPrompt(ctx.text, ctx.messages);
      if (!s.promptStreaming) return await s.prompt(input, { signal: ctx.signal });
      // Streamed, to stop at the end of the first line.
      const stop = new AbortController();
      const onAbort = () => stop.abort();
      ctx.signal.addEventListener("abort", onAbort);
      const reader = s.promptStreaming(input, { signal: stop.signal }).getReader();
      let out = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          out += value;
          if (out.includes("\n") || out.length > MAX_SUGGESTION_CHARS) break;
        }
      } finally {
        ctx.signal.removeEventListener("abort", onAbort);
        stop.abort();
        reader.cancel().catch(() => {});
      }
      return out;
    } finally {
      s.destroy();
    }
  };
  return Object.assign(source, {
    dispose() {
      void session?.then((s) => s?.destroy());
      session = null;
    },
  });
}

// ----- the composer controller ---------------------------------------------------------------

/** The ghost text's CSS, added to the chat's shadow root with this module (not in `CHAT_CSS`). */
export const GHOST_CSS = `
.ghost-mirror {
  position: absolute; margin: 0; z-index: 1; pointer-events: none; overflow: hidden;
  white-space: pre-wrap; overflow-wrap: break-word; word-break: normal;
  border-style: solid; border-color: transparent; background: transparent; color: transparent;
}
.ghost-text { color: var(--_muted, #888); opacity: 0.9; }
.ghost-setting { display: flex; flex-direction: column; gap: 4px; }
.ghost-toggle { display: inline-flex; align-items: center; gap: 7px; cursor: pointer; }
.ghost-toggle input { accent-color: var(--_accent); margin: 0; }
.ghost-hint { font-size: 0.88em; color: var(--_muted); }
`;

function addStyles(node: Node): void {
  const root = node.getRootNode();
  const target = root instanceof ShadowRoot ? root : document.head;
  if (!target || target.querySelector?.("style[data-acp-ghost]")) return;
  const style = document.createElement("style");
  style.setAttribute("data-acp-ghost", "");
  style.textContent = GHOST_CSS;
  target.append(style);
}

const TOGGLE_HINTS: Record<string, string> = {
  judge:
    "Tab accepts a completion. A decision provider sees candidate words, the unfinished message and the end of the last reply.",
  paidJudge:
    "Tab accepts a completion. Choosing a word makes a paid request to OpenRouter with candidate words, the unfinished message and the end of the last reply.",
  words: "Tab finishes a word from earlier messages. The last 200 prompts are kept with your settings on this device.",
  byok: "Grey text continues what you type; Tab accepts it. Each suggestion is a small extra request to your BYOK provider, paid like your messages (BYOK mode only), so it starts off.",
  builtin:
    "Grey text continues what you type; Tab accepts it. Uses the browser's built-in model on this device (Chrome, once it is downloaded); nothing leaves the device.",
};

/** The "Suggest completions" checkbox of the chat's settings. */
export function ghostSettingsToggle(
  container: HTMLElement,
  options: { checked: boolean; sourceName: string; onChange(on: boolean): void },
): { set(on: boolean): void } {
  addStyles(container);
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = options.checked;
  box.addEventListener("change", () => options.onChange(box.checked));
  const label = document.createElement("label");
  label.className = "ghost-toggle";
  const text = document.createElement("span");
  text.textContent = "Suggest completions";
  label.append(box, text);
  const hint = document.createElement("div");
  hint.className = "ghost-hint";
  hint.textContent = TOGGLE_HINTS[options.sourceName] ?? "Grey text continues what you type; Tab accepts it.";
  container.replaceChildren(label, hint);
  return {
    set(on) {
      box.checked = on;
    },
  };
}

/** What the chat gives the controller. */
export interface GhostTextParams {
  input: HTMLTextAreaElement;
  source: GhostSource;
  /** `"byok"`, `"builtin"` or `"custom"`: named in the events. */
  sourceName: string;
  debounceMs?: number;
  minChars?: number;
  /** Whether suggestions are wanted now (the user's setting, no running turn, no open menu). */
  enabled(): boolean;
  messages(): GhostMessage[];
  /** Dispatches an event on the chat's element. */
  emit(name: "acp-ghost-suggestion" | "acp-ghost-accepted", detail: unknown): void;
}

export interface GhostText {
  /** The suggestion shown now (`null`: none). */
  readonly suggestion: string | null;
  /** The chat's keydown handler calls this first (after its menu); `true`: handled. */
  handleKey(e: KeyboardEvent): boolean;
  /** Hide the suggestion and stop pending work after a programmatic change of text. */
  sync(): void;
  /** Hides the suggestion and stops a pending request. */
  dismiss(): void;
  dispose(): void;
}

const CACHE_SIZE = 64;
const NAV_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);

/** In the middle of a `/` command (at the start) or an `@` mention: the chat's menus own those. */
export function inMenuToken(text: string): boolean {
  return /^\/\S*$/.test(text) || /(?:^|\s)@\S*$/.test(text);
}

const MIRROR_STYLES = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariant",
  "fontStretch",
  "lineHeight",
  "letterSpacing",
  "wordSpacing",
  "textTransform",
  "textIndent",
  "tabSize",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "boxSizing",
  "direction",
] as const;

/**
 * Ghost text for a textarea: a mirror element over it (same box, font and wrapping; the typed
 * text transparent) shows the suggestion after the caret. Typing, Esc, moving the caret, blur and
 * IME composition hide it; Tab accepts it, Ctrl/Cmd+→ its next word.
 */
export function createGhostText(params: GhostTextParams): GhostText {
  return controller(params);
}

function lastReply(messages: GhostMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") return messages[i]!.text;
  }
  return "";
}

interface Suggestion {
  text: string;
  source: string;
  judged?: boolean;
}

function availableJudge(judge: GhostOptions["judge"], hooks?: GhostChatHooks) {
  if (judge !== "byok") return judge;
  const conn = hooks?.byok();
  return conn?.api === "openai" && conn.apiKey && conn.apiKey !== "no-key" && isOpenRouterUrl(conn.baseUrl)
    ? conn
    : undefined;
}

/** Keep the spelling already on screen when the writer continues the same word. */
function continuation(local: Suggestion | undefined, next: string, end: string, source: string): Suggestion {
  if (!local) return { text: next, source };
  if (end.toLowerCase() !== local.text.toLowerCase() || end === next) return local;
  return { text: local.text + next.slice(end.length), source };
}

function controller(
  params: Omit<GhostTextParams, "source"> & { source: GhostSource | "words" },
  hooks?: GhostChatHooks,
  options?: GhostOptions,
) {
  const { input, source, sourceName } = params;
  const debounceMs = params.debounceMs ?? 350;
  const words = hooks && ghostWords(hooks.storage, `${hooks.storageKey}:words`);
  const requestMin = params.minChars ?? (source === "words" ? 2 : 3);
  const cache = new Map<string, Suggestion>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inflight: AbortController | null = null;
  let composing = false;
  let draft = input.value;
  /** What is shown now. */
  let shown: { text: string; suggestion: Suggestion } | null = null;
  /** The last suggestion, kept while the user types it through. */
  let last: { text: string; suggestion: Suggestion } | null = null;

  const mirror = document.createElement("div");
  mirror.className = "ghost-mirror";
  mirror.setAttribute("part", "ghost");
  mirror.setAttribute("aria-hidden", "true");
  mirror.hidden = true;
  const typed = document.createElement("span");
  typed.className = "ghost-typed";
  const ghost = document.createElement("span");
  ghost.className = "ghost-text";
  mirror.append(typed, ghost);
  input.after(mirror);
  addStyles(input);

  const focused = () => (input.getRootNode() as Document | ShadowRoot).activeElement === input;
  const caretAtEnd = () => input.selectionStart === input.value.length && input.selectionEnd === input.value.length;

  function remember(text: string, suggestion: Suggestion): void {
    cache.delete(text);
    cache.set(text, suggestion);
    if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  }

  function place(): void {
    const cs = getComputedStyle(input);
    const style = mirror.style as unknown as Record<string, string>;
    for (const key of MIRROR_STYLES) style[key] = (cs as unknown as Record<string, string>)[key] ?? "";
    // The input's scrollbar narrows its text: the mirror wraps at the same width.
    const borders = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
    const scrollbar = Math.max(0, input.offsetWidth - input.clientWidth - borders);
    if (scrollbar) style.paddingRight = `${(parseFloat(cs.paddingRight) || 0) + scrollbar}px`;
    style.top = `${input.offsetTop}px`;
    style.left = `${input.offsetLeft}px`;
    style.width = `${input.offsetWidth}px`;
    style.height = `${input.offsetHeight}px`;
    mirror.scrollTop = input.scrollTop;
  }

  function show(text: string, suggestion: Suggestion, announce = false): void {
    shown = { text, suggestion };
    last = shown;
    typed.textContent = text;
    ghost.textContent = suggestion.text;
    mirror.hidden = false;
    place();
    if (announce) params.emit("acp-ghost-suggestion", { text: suggestion.text, source: suggestion.source });
  }

  function hide(): void {
    shown = null;
    if (!mirror.hidden) {
      mirror.hidden = true;
      typed.textContent = "";
      ghost.textContent = "";
    }
  }

  function stop(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    inflight?.abort();
    inflight = null;
  }

  /** Hides it and forgets it (Esc, caret moved, blur). */
  function dismiss(): void {
    stop();
    hide();
    last = null;
  }

  function reset(): void {
    dismiss();
    cache.clear();
  }

  function eligible(text: string): boolean {
    return !composing && focused() && caretAtEnd() && !inMenuToken(text) && params.enabled();
  }

  async function fire(
    text: string,
    local?: Suggestion,
    guess?: WordGuess,
    judge?: DecisionProvider | GhostByokConnection,
  ): Promise<void> {
    timer = null;
    if (input.value !== text || !eligible(text)) return;
    const ac = new AbortController();
    inflight = ac;
    const { signal } = ac;
    let raw: string | null | undefined;
    if (source !== "words") {
      try {
        raw = await source({ text, cursor: text.length, messages: params.messages(), signal });
      } catch (err) {
        if (!signal.aborted) console.debug("acp-web ghost: no suggestion", err);
      }
    }
    if (signal.aborted || input.value !== text) return;
    const next = cleanSuggestion(text, raw);
    const end = wordEnd(next);
    let picked: Suggestion | undefined;
    if (judge && guess) {
      try {
        const { judgeWord } = await import("./ghost-judge.js");
        const writer = { word: next ? guess.prefix + end : "", text: next, source: sourceName };
        picked = await judgeWord(judge, guess, text, writer, signal, options?.judgeThreshold);
      } catch (err) {
        if (!signal.aborted) console.debug("acp-web ghost: judge unavailable", err);
      }
    }
    if (inflight === ac) inflight = null;
    if (signal.aborted || input.value !== text || !eligible(text)) return;
    const suggestion = picked ?? continuation(local, next, end, sourceName);
    if (picked || raw != null) remember(text, suggestion);
    if (suggestion.text && suggestion.text !== shown?.suggestion.text) show(text, suggestion, true);
  }

  function typedThrough(text: string): Suggestion | undefined {
    if (!last || text.length <= last.text.length || !text.startsWith(last.text)) return;
    const added = text.slice(last.text.length);
    if (!last.suggestion.text.startsWith(added)) return;
    const rest = last.suggestion.text.slice(added.length);
    if (rest.trim()) return { ...last.suggestion, text: rest };
  }

  /** After each change of the text: hide, cancel, then type through, the cache, or a new request. */
  function onInput(): void {
    stop();
    hide();
    const text = input.value;
    draft = text;
    if (!eligible(text)) return;
    // A local preview can still be extended or judged as the user types on.
    const rest = typedThrough(text);
    if (rest && (rest.judged || rest.source !== "words")) {
      remember(text, rest);
      show(text, rest);
      return;
    }
    const cached = cache.get(text);
    if (cached) {
      if (cached.text) show(text, cached);
      return;
    }
    const request = text.trim().length >= requestMin;
    const judge = request ? availableJudge(options?.judge, hooks) : undefined;
    const guess = rest && !judge ? undefined : words?.suggest(text, lastReply(params.messages()));
    let local = rest;
    if (!local && guess?.suffix && (source === "words" || guess.share >= 0.5)) {
      local = { text: guess.suffix, source: "words" };
    }
    if (local && !judge) show(text, local, !rest);
    if (request && (source !== "words" || (judge && local))) {
      timer = setTimeout(() => void fire(text, local, guess, judge), debounceMs);
    }
  }

  function insert(part: string): void {
    const before = input.value;
    const end = before.length;
    input.setSelectionRange(end, end);
    let done: boolean;
    try {
      // Keeps the browser's undo history; fires `input` itself.
      done = typeof document.execCommand === "function" && document.execCommand("insertText", false, part);
    } catch {
      done = false;
    }
    if (!done || input.value === before) {
      input.setRangeText(part, end, end, "end");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  function accept(wordOnly: boolean): void {
    if (!shown) return;
    const { text: suggestion, source } = shown.suggestion;
    const part = wordOnly ? (/^\s*\S+/.exec(suggestion)?.[0] ?? suggestion) : suggestion;
    insert(part);
    params.emit("acp-ghost-accepted", { text: part, source, partial: part.length < suggestion.length });
  }

  const onCaret = () => {
    if (!caretAtEnd()) dismiss();
  };
  const onCompositionStart = () => {
    composing = true;
    dismiss();
  };
  const onCompositionEnd = () => {
    composing = false;
    onInput();
  };
  const onScroll = () => {
    if (shown) mirror.scrollTop = input.scrollTop;
  };
  const onInputEvent = (e: Event) => {
    if (composing || (e as InputEvent).isComposing) return;
    onInput();
  };
  input.addEventListener("input", onInputEvent);
  input.addEventListener("compositionstart", onCompositionStart);
  input.addEventListener("compositionend", onCompositionEnd);
  input.addEventListener("blur", dismiss);
  input.addEventListener("click", onCaret);
  input.addEventListener("select", onCaret);
  input.addEventListener("selectionchange", onCaret);
  input.addEventListener("scroll", onScroll);

  return {
    get suggestion() {
      return shown?.suggestion.text ?? null;
    },
    reset,
    learn(prompt?: string) {
      reset();
      if (prompt && hooks?.setting.get()) words?.learn(prompt);
    },
    handleKey(e: KeyboardEvent) {
      if (e.isComposing || composing) return false;
      if (shown && input.value !== shown.text) hide();
      if (!shown) {
        if (e.key === "Escape" || NAV_KEYS.has(e.key)) dismiss();
        return false;
      }
      const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
      if (e.key === "Tab" && plain) {
        e.preventDefault();
        accept(false);
        return true;
      }
      if (e.key === "ArrowRight" && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        accept(true);
        return true;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
        return true;
      }
      if (NAV_KEYS.has(e.key)) dismiss();
      return false;
    },
    sync() {
      if (input.value !== draft) {
        stop();
        hide();
      }
    },
    dismiss,
    dispose() {
      dismiss();
      input.removeEventListener("input", onInputEvent);
      input.removeEventListener("compositionstart", onCompositionStart);
      input.removeEventListener("compositionend", onCompositionEnd);
      input.removeEventListener("blur", dismiss);
      input.removeEventListener("click", onCaret);
      input.removeEventListener("select", onCaret);
      input.removeEventListener("selectionchange", onCaret);
      input.removeEventListener("scroll", onScroll);
      (source as { dispose?: () => void }).dispose?.();
      mirror.remove();
    },
  };
}

// ----- the chat's side -----------------------------------------------------------------------

/** What the chat hands `attachGhostText` (its state, read when needed). */
export interface GhostChatHooks {
  storage?: SettingsStorage | null;
  storageKey?: string;
  input: HTMLTextAreaElement;
  /** Where the "Suggest completions" setting goes (`null`: no setting). */
  settingsSlot: HTMLElement | null;
  /** No turn running, no menu open. */
  idle(): boolean;
  messages(): GhostMessage[];
  emit(name: "acp-ghost-suggestion" | "acp-ghost-accepted", detail: unknown): void;
  /** The BYOK connection of the settings, `null` outside BYOK mode or without a key. */
  byok(): (Omit<GhostByokConnection, "model"> & { model: string; preset?: { id: string; ghostModel?: string } }) | null;
  /** The user's "Suggest completions" setting (saved by the chat). */
  setting: { get(): boolean; set(on: boolean): void };
}

export interface GhostChatText extends GhostText {
  /** Forget cached suggestions when the conversation changes. */
  reset(): void;
  /** Clear the cache after a send and learn the plain prompt, if any. */
  learn(prompt?: string): void;
  /** Shows the setting's current value (after `updateSettings`). */
  syncSetting(): void;
}

/** Ghost text for the chat (`ghost` option): the source, the controller and the setting. */
export function attachGhostText(options: GhostOptions, hooks: GhostChatHooks): GhostChatText {
  const sourceName = typeof options.source === "function" ? "custom" : (options.source ?? "words");
  const source =
    options.source === "byok"
      ? byokGhostSource(() => {
          const conn = hooks.byok();
          if (!conn) return null;
          const { preset, ...rest } = conn;
          const id = preset?.id ?? "";
          const fallback = Object.hasOwn(DEFAULT_GHOST_MODELS, id) ? DEFAULT_GHOST_MODELS[id] : undefined;
          return { ...rest, model: options.model || preset?.ghostModel || fallback || conn.model };
        }, options.maxTokens)
      : options.source === "builtin"
        ? builtinGhostSource()
        : (options.source ?? "words");
  const text = controller(
    {
      input: hooks.input,
      source,
      sourceName,
      debounceMs: options.debounceMs,
      minChars: options.minChars,
      enabled: () => hooks.setting.get() && hooks.idle(),
      messages: hooks.messages,
      emit: hooks.emit,
    },
    hooks,
    options,
  );
  const toggle = hooks.settingsSlot
    ? ghostSettingsToggle(hooks.settingsSlot, {
        checked: hooks.setting.get(),
        sourceName:
          options.judge === "byok" ? "paidJudge" : options.judge && sourceName !== "byok" ? "judge" : sourceName,
        onChange: (on) => {
          hooks.setting.set(on);
          if (!on) text.dismiss();
        },
      })
    : null;
  return Object.assign(text, { syncSetting: () => toggle?.set(hooks.setting.get()) });
}
