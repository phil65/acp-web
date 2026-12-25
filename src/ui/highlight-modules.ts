/**
 * `acp-web/ui/highlight`: the modules of `@pierre/highlights` as imports that a bundler can follow.
 * Not part of `acp-web/ui`, so apps without the optional package still build.
 */

const MODULES: Record<string, () => Promise<unknown>> = {
  core: () => import("@pierre/highlights/core"),
  "themes/pierre-light": () => import("@pierre/highlights/themes/pierre-light"),
  "themes/pierre-dark": () => import("@pierre/highlights/themes/pierre-dark"),
  "langs/typescript": () => import("@pierre/highlights/langs/typescript"),
  "langs/python": () => import("@pierre/highlights/langs/python"),
  "langs/rust": () => import("@pierre/highlights/langs/rust"),
  "langs/json": () => import("@pierre/highlights/langs/json"),
  "langs/shellscript": () => import("@pierre/highlights/langs/shellscript"),
  "langs/html": () => import("@pierre/highlights/langs/html"),
  "langs/css": () => import("@pierre/highlights/langs/css"),
  "langs/yaml": () => import("@pierre/highlights/langs/yaml"),
  "langs/diff": () => import("@pierre/highlights/langs/diff"),
};

/**
 * The `load` function of the chat's `highlight` option for bundled apps: the default themes and
 * languages (`DEFAULT_HIGHLIGHT_LANGS`), each loaded on first use. For more, wrap it and import the
 * others yourself.
 */
export async function loadHighlights(path: string): Promise<unknown> {
  const load = MODULES[path];
  if (!load) throw new Error(`"${path}" of @pierre/highlights is not in acp-web/ui/highlight: import it yourself`);
  return load();
}
