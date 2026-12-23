/**
 * Markdown for agent output: `@pierre/words`' DOM renderer (WebAssembly, CommonMark + GFM), loaded
 * on first use, with plain text while it loads and where WebAssembly (with SIMD) can't run.
 *
 * Agent output is untrusted. Raw HTML never becomes elements (words 0.3.0 drops it; later
 * versions show it as text with `escapeHtml`), links keep only safe schemes (http, https, mailto,
 * tel, relative), and images in the Markdown are not loaded unless `allowRemoteImages` is set.
 */

/** Highlights one code block: escaped HTML for the inside of `<code>`, or `null` for plain text. */
export type HighlightCode = (code: string, language: string) => string | null;

export interface MarkdownViewOptions {
  /**
   * Code highlighting hook (trusted code: it must escape the code it returns). Without it, code
   * blocks are plain monospace text.
   */
  highlightCode?: HighlightCode;
  /**
   * Load images the Markdown links to (`![alt](https://…)`). Default `false`: an image URL can
   * carry conversation text to another server (a prompt-injected agent could do that), so such
   * images are left out. Images the agent returns as ACP content blocks are not affected.
   */
  allowRemoteImages?: boolean;
}

/** Renders one message's Markdown into an element, again on every update. */
export interface MarkdownView {
  /** Renders `text`; `streaming` while more text may follow (unfinished syntax is completed). */
  update(text: string, streaming: boolean): void;
  /** Renders a scheduled update now (updates during a stream are coalesced to one per frame). */
  flush?(): void;
  /** Renders everything again (e.g. once code highlighting for a language has loaded). */
  refresh?(): void;
  dispose(): void;
}

/** Makes the view for one message; pass your own as `renderMarkdown` to replace the renderer. */
export type MarkdownRendererFactory = (target: HTMLElement, options: MarkdownViewOptions) => MarkdownView;

let wasmProbe: boolean | undefined;

/**
 * Whether WebAssembly with SIMD can be compiled and run synchronously here (words needs both). It is
 * false in engines without SIMD (Safari before 16.4) and where a CSP blocks WebAssembly. Cached.
 */
export function canUseWasm(): boolean {
  if (wasmProbe !== undefined) return wasmProbe;
  try {
    // (module (func (result v128) i32.const 0 i8x16.splat i8x16.popcnt)): needs SIMD to compile.
    const bytes = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b, 0x03, 0x02, 0x01, 0x00,
      0x0a, 0x0a, 0x01, 0x08, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0xfd, 0x62, 0x0b,
    ]);
    new WebAssembly.Instance(new WebAssembly.Module(bytes));
    wasmProbe = true;
  } catch {
    wasmProbe = false;
  }
  return wasmProbe;
}

/** The URL schemes a link may use; anything else (javascript:, data:, vbscript:, file:, …) is dropped. */
const SAFE_LINK = /^(?:https?|mailto|tel):/i;

/**
 * The URL policy for Markdown links (`key: "href"`) and images (`key: "src"`): a URL to keep, or
 * `null` to drop it. words checks the result again with its own rules.
 */
export function safeMarkdownUrl(url: string, key: "href" | "src", allowRemoteImages = false): string | null {
  // Control characters and spaces are ignored by URL parsers: "java\tscript:" is "javascript:".
  // eslint-disable-next-line no-control-regex
  const compact = url.replace(/[\u0000- \u007f-\u009f]/g, "");
  if (key === "src") return allowRemoteImages && /^https?:/i.test(compact) ? url : null;
  if (compact.startsWith("//") || compact.startsWith("\\") || compact.startsWith("/\\")) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact);
  if (scheme) return SAFE_LINK.test(compact) ? url : null;
  return url; // relative or a fragment
}

/** Plain text, for the fallback and while words loads. */
export function createPlainTextView(target: HTMLElement): MarkdownView {
  target.dataset.markdownFallback = "";
  return {
    update(text) {
      target.textContent = text;
    },
    dispose() {},
  };
}

interface WordsDomRenderer {
  connect(): void;
  disconnect(): void;
  update(source: string, incomplete: boolean, active?: boolean): void;
}

type CreateDomRenderer = (root: HTMLElement, options: Record<string, unknown>) => WordsDomRenderer;

let wordsModule: Promise<CreateDomRenderer | null> | undefined;
/** The loaded renderer factory (`null`: unavailable), once `wordsModule` settled. */
let wordsLoaded: CreateDomRenderer | null | undefined;

/** Loads words' DOM renderer once; `null` when WebAssembly can't run or the module fails to load. */
function loadWords(): Promise<CreateDomRenderer | null> {
  wordsModule ??= canUseWasm()
    ? import("@pierre/words/html").then(
        (m) => (wordsLoaded = m.createDomRenderer as unknown as CreateDomRenderer),
        () => (wordsLoaded = null),
      )
    : Promise.resolve((wordsLoaded = null));
  return wordsModule;
}

/** Opens links in a new tab, without giving the opened page a handle on this one. */
function linkHook(html: string): string {
  return html.replace(/^<a /, '<a target="_blank" rel="noopener noreferrer nofollow" ');
}

function wordsOptions(options: MarkdownViewOptions): Record<string, unknown> {
  const highlight = options.highlightCode;
  return {
    // words > 0.3.0: raw HTML shows as text. 0.3.0 doesn't know the option and drops raw HTML.
    escapeHtml: true,
    urlTransform: (url: string, key: "href" | "src") => safeMarkdownUrl(url, key, options.allowRemoteImages),
    components: { a: linkHook },
    controls: { code: { copy: true, download: false } },
    lineNumbers: false,
    ...(highlight
      ? {
          plugins: {
            code: { highlight: ({ code, language }: { code: string; language: string }) => highlight(code, language) },
          },
        }
      : {}),
  };
}

const nextFrame: (cb: () => void) => unknown =
  typeof requestAnimationFrame === "function" ? (cb) => requestAnimationFrame(cb) : (cb) => setTimeout(cb, 16);

/**
 * The default renderer: words' DOM renderer, which keeps finished blocks and patches only the
 * open end of the message while it streams. Updates during a stream are coalesced to one per
 * frame; the final update renders at once and without completing unfinished syntax.
 */
export function createMarkdownView(target: HTMLElement, options: MarkdownViewOptions = {}): MarkdownView {
  let renderer: WordsDomRenderer | null = null;
  let fallback: MarkdownView | null = createPlainTextView(target);
  let text = "";
  let streaming = false;
  let scheduled = false;
  let disposed = false;

  const render = () => {
    scheduled = false;
    if (disposed) return;
    if (renderer) renderer.update(text, streaming, streaming);
    else fallback?.update(text, streaming);
  };

  const attach = (create: CreateDomRenderer | null) => {
    if (disposed || !create || renderer) return;
    try {
      target.textContent = "";
      delete target.dataset.markdownFallback;
      renderer = create(target, wordsOptions(options));
      renderer.connect();
      fallback = null;
    } catch {
      renderer = null;
      fallback ??= createPlainTextView(target);
    }
    render();
  };
  if (wordsLoaded !== undefined) attach(wordsLoaded);
  else void loadWords().then(attach);

  return {
    update(nextText, nextStreaming) {
      text = nextText;
      streaming = nextStreaming;
      if (!streaming) {
        render();
      } else if (!scheduled) {
        scheduled = true;
        nextFrame(render);
      }
    },
    flush() {
      if (scheduled) render();
    },
    refresh() {
      // words reuses the output of finished blocks: a fresh renderer formats them again.
      if (!renderer || disposed) return;
      const create = wordsLoaded;
      renderer.disconnect();
      renderer = null;
      if (create) attach(create);
    },
    dispose() {
      disposed = true;
      renderer?.disconnect();
      renderer = null;
    },
  };
}

/** Resolves once words has loaded (or failed to), e.g. before reading rendered output in tests. */
export function markdownReady(): Promise<boolean> {
  return loadWords().then((create) => create !== null);
}

/** For tests: forget the cached WebAssembly probe and module. */
export function resetMarkdownForTests(probe?: boolean): void {
  wasmProbe = probe;
  wordsModule = undefined;
  wordsLoaded = undefined;
}
