/**
 * Code highlighting with `@pierre/highlights` (an optional peer dependency): off by default; with
 * `highlight: true` its `/core` entry, a light and a dark theme and the language of a code block are
 * loaded the first time such a block appears. Until then, and for languages it doesn't have or
 * that fail to load, code stays plain.
 */

/** `highlight` option of the chat. */
export interface HighlightOptions {
  /**
   * Languages to load on demand: module ids of `@pierre/highlights/langs/*` (each covers its
   * aliases, e.g. `typescript` covers js, jsx, ts, tsx). Default `DEFAULT_HIGHLIGHT_LANGS`.
   */
  langs?: string[];
  /** Theme module ids of `@pierre/highlights/themes/*`. Default `pierre-light` / `pierre-dark`. */
  themes?: { light: string; dark: string };
  /**
   * Loads a module of `@pierre/highlights` by its subpath (`"core"`, `"langs/rust"`,
   * `"themes/pierre-dark"`). Default: `import()` next to `@pierre/highlights/core` as the page
   * resolves it (an import map entry for `@pierre/highlights/core` is enough). A bundler can't
   * follow that: pass `loadHighlights` of `acp-web/ui/highlight` there.
   */
  load?: (path: string) => Promise<unknown>;
}

/** Languages loaded on demand by default (about 4 to 23 KB each). */
export const DEFAULT_HIGHLIGHT_LANGS = [
  "typescript",
  "python",
  "rust",
  "json",
  "shellscript",
  "html",
  "css",
  "yaml",
  "diff",
];

/** Fence names of the default languages before their modules (which list all aliases) load. */
const KNOWN_ALIASES: Record<string, string> = {
  js: "typescript",
  javascript: "typescript",
  jsx: "typescript",
  ts: "typescript",
  tsx: "typescript",
  mjs: "typescript",
  cjs: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  py: "python",
  python: "python",
  rs: "rust",
  rust: "rust",
  json: "json",
  jsonc: "json",
  sh: "shellscript",
  bash: "shellscript",
  shell: "shellscript",
  zsh: "shellscript",
  console: "shellscript",
  shellscript: "shellscript",
  html: "html",
  htm: "html",
  css: "css",
  yaml: "yaml",
  yml: "yaml",
  diff: "diff",
  patch: "diff",
};

interface Theme {
  name: string;
}

interface HighlighterInstance {
  codeToHtml(code: string, options: Record<string, unknown>): Uint8Array;
  codeToTokens(
    code: string,
    options: Record<string, unknown>,
  ): { tokens: { content: string; color?: string; htmlStyle?: Record<string, string> }[][] };
}

interface Language {
  name: string;
  aliases?: Record<string, number>;
}

/** A token of highlighted code: text and its color (a CSS value). */
export interface CodeToken {
  content: string;
  color?: string;
}

export interface LazyHighlighter {
  /** Escaped HTML for the inside of `<code>`, or `null` (not loaded yet, or an unknown language). */
  html(code: string, language: string): string | null;
  /** Tokens per line, or `null` like `html`. */
  tokens(code: string, language: string): CodeToken[][] | null;
  /** Starts loading `language` (when it is one of `langs`); `true` when it is ready already. */
  want(language: string): boolean;
  /** Called after a language finished loading; returns its removal. */
  onLoad(listener: () => void): () => void;
}

function defaultLoad(path: string): Promise<unknown> {
  const spec = `@pierre/highlights/${path}`;
  let url = spec;
  try {
    // Next to /core as this page resolves it, so one import map entry is enough.
    const core = (import.meta as { resolve?: (s: string) => string }).resolve?.("@pierre/highlights/core");
    if (core && path !== "core") url = new URL(`./${path}.js`, core).href;
    else if (core) url = core;
  } catch {
    // no import.meta.resolve, or nothing maps the package: try the bare name
  }
  return import(/* @vite-ignore */ url);
}

const decoder = new TextDecoder();

/** One highlighter per options object of a chat; nothing is loaded before `want()`. */
export function createLazyHighlighter(options: HighlightOptions = {}): LazyHighlighter {
  const langs = new Set(options.langs ?? DEFAULT_HIGHLIGHT_LANGS);
  const themeIds = options.themes ?? { light: "pierre-light", dark: "pierre-dark" };
  const load = options.load ?? defaultLoad;
  const listeners = new Set<() => void>();
  /** Fence name -> module id, extended by each loaded module's aliases. */
  const aliases = new Map<string, string>(Object.entries(KNOWN_ALIASES).filter(([, id]) => langs.has(id)));
  for (const id of langs) aliases.set(id, id);
  const loaded = new Set<string>(); // fence names that highlight now
  const loading = new Map<string, Promise<void>>();
  let base: Promise<{
    core: { createHighlighter(o: unknown): Promise<HighlighterInstance> };
    themes: Theme[];
  } | null> | null = null;
  let highlighter: HighlighterInstance | null = null;
  let themeNames = { light: "", dark: "" };
  const languages: Language[] = [];
  let rebuild: Promise<void> = Promise.resolve();

  const moduleDefault = <T>(m: unknown): T => ((m as { default?: T }).default ?? m) as T;

  function loadBase() {
    base ??= Promise.all([load("core"), load(`themes/${themeIds.light}`), load(`themes/${themeIds.dark}`)]).then(
      ([core, light, dark]) => {
        const themes = [moduleDefault<Theme>(light), moduleDefault<Theme>(dark)];
        themeNames = { light: themes[0]!.name, dark: themes[1]!.name };
        return { core: core as { createHighlighter(o: unknown): Promise<HighlighterInstance> }, themes };
      },
      (err) => {
        console.warn(
          "acp-web: code is not highlighted, as @pierre/highlights could not be loaded. In a bundled app, pass " +
            "`highlight: { load: loadHighlights }` with `loadHighlights` from acp-web/ui/highlight.",
          err,
        );
        return null;
      },
    );
    return base;
  }

  function loadLanguage(id: string): Promise<void> {
    let p = loading.get(id);
    if (p) return p;
    p = (async () => {
      const b = await loadBase();
      if (!b) return;
      const language = moduleDefault<Language>(await load(`langs/${id}`));
      // A highlighter's languages are fixed: serialize rebuilds so an earlier build cannot
      // overwrite a newer one, and only keep a language after createHighlighter() succeeds.
      const step = rebuild.then(async () => {
        const nextHighlighter = await b.core.createHighlighter({
          langs: [...languages, language],
          themes: b.themes,
        });
        languages.push(language);
        highlighter = nextHighlighter;
        loaded.add(id);
        for (const name of Object.keys(language.aliases ?? {})) {
          aliases.set(name, id);
          loaded.add(name);
        }
        for (const name of aliases.keys()) if (aliases.get(name) === id) loaded.add(name);
        for (const listener of listeners) listener();
      });
      rebuild = step.catch(() => {});
      await step;
    })().catch(() => {
      // unavailable: code stays plain
    });
    loading.set(id, p);
    return p;
  }

  const themeOptions = () => ({ themes: themeNames, defaultColor: "light-dark()" });

  const ready = (language: string) => highlighter !== null && loaded.has(language.toLowerCase());

  return {
    html(code, language) {
      if (!ready(language)) return null;
      try {
        const out = decoder.decode(highlighter!.codeToHtml(code, { lang: language.toLowerCase(), ...themeOptions() }));
        const start = out.indexOf("<code>");
        const end = out.lastIndexOf("</code>");
        return start >= 0 && end > start ? out.slice(start + 6, end) : null;
      } catch {
        return null;
      }
    },
    tokens(code, language) {
      if (!ready(language)) return null;
      try {
        return highlighter!
          .codeToTokens(code, { lang: language.toLowerCase(), ...themeOptions() })
          .tokens.map((line) => line.map((t) => ({ content: t.content, color: t.htmlStyle?.color ?? t.color })));
      } catch {
        return null;
      }
    },
    want(language) {
      const name = language.toLowerCase();
      if (ready(name)) return true;
      const id = aliases.get(name);
      if (id) void loadLanguage(id);
      return false;
    },
    onLoad(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
