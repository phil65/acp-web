/**
 * A small view of a tool call's `diff` content: the changed files, and the patch when the agent
 * sends one (hunks, added and removed lines). It computes no diffs itself. Patch text is untrusted
 * and only ever set as text.
 */
import type { ToolCallDiff } from "../client.js";
import type { CodeToken } from "./highlight.js";

/** The ACP v1 shape (`path`, `oldText`, `newText`), when an agent still sends it. */
export interface V1Diff {
  type: "diff";
  path: string;
  oldText?: string | null;
  newText: string;
}

/** Renders one `diff` content item into `element` (replace the built-in view with `renderDiff`). */
export type DiffRenderer = (diff: ToolCallDiff | V1Diff, element: HTMLElement) => void;

export interface DiffViewOptions {
  /** Highlighted tokens of one line, by fence language (`null`: plain). */
  tokens?: (code: string, language: string) => CodeToken[][] | null;
}

/** Patches longer than this many lines start folded. */
const FOLD_LINES = 120;
/** At most this many lines of one file are shown. */
const MAX_FILE_LINES = 1500;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The fence language for a path's extension (`src/a.ts` -> `ts`). */
function languageOf(path: string): string {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

const ESCAPES: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };

/** A path as git writes it: quoted, with C escapes (UTF-8 bytes in octal), when it is unusual. */
function unquote(path: string): string {
  if (!/^".*"$/.test(path)) return path;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (const [, octal, escaped, plain] of path.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) {
    if (octal) bytes.push(parseInt(octal, 8));
    else bytes.push(...encoder.encode(escaped ? (ESCAPES[escaped] ?? escaped) : plain));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The path of a `---` or `+++` line, without git's `a/` or `b/`. */
function headerPath(line: string, prefix: RegExp): string {
  return unquote(line.slice(4).replace(/\t.*$/, "")).replace(prefix, "");
}

/**
 * The new path of a `diff --git` line, with git's `a/` and `b/` or, as ACP asks for, without.
 * "" when spaces make it ambiguous (two different paths): the lines after it name them.
 */
function gitHeaderPath(line: string): string {
  const paths = line.slice("diff --git ".length);
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(paths);
  if (quoted) {
    const [from, to] = [unquote(quoted[1]!), unquote(quoted[2]!)];
    return from.startsWith("a/") && to.startsWith("b/") ? to.slice(2) : to;
  }
  const prefixed = /^a\/(.+) b\/(.+)$/.exec(paths);
  if (prefixed) return prefixed[2]!;
  const middle = (paths.length - 1) / 2;
  return paths[middle] === " " && paths.slice(0, middle) === paths.slice(middle + 1) ? paths.slice(0, middle) : "";
}

interface PatchFile {
  path: string;
  lines: string[];
}

/** Splits a git patch into files; headers count only between hunks (hunk sizes from `@@`). */
function splitPatch(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  let current: PatchFile | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  const lines = patch.replace(/\r\n?/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const start = (path: string) => {
    current = { path, lines: [] };
    files.push(current);
    return current;
  };
  for (const line of lines) {
    // A hunk line starts with " ", "+", "-" or "\\" (an empty line is an empty context line);
    // anything else ends the hunk early (a patch with wrong counts).
    if ((oldLeft > 0 || newLeft > 0) && line !== "" && !" +-\\".includes(line[0]!)) {
      oldLeft = 0;
      newLeft = 0;
    }
    if (oldLeft > 0 || newLeft > 0) {
      const file = current ?? start("");
      file.lines.push(line);
      if (line.startsWith("+")) newLeft--;
      else if (line.startsWith("-")) oldLeft--;
      else if (!line.startsWith("\\")) {
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      start(gitHeaderPath(line));
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      (current ?? start("")).lines.push(line);
      continue;
    }
    if (line.startsWith("--- ")) {
      const file: PatchFile =
        current && !(current as PatchFile).lines.some((l) => l.startsWith("@@")) ? current : start("");
      const from = headerPath(line, /^a\//);
      if (!file.path && from !== "/dev/null") file.path = from;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const to = headerPath(line, /^b\//);
      if (current && to !== "/dev/null") (current as PatchFile).path = to;
      continue;
    }
    const target = /^(?:rename|copy) to (.+)$/.exec(line);
    if (target && current) {
      (current as PatchFile).path = unquote(target[1]!);
      continue;
    }
    if (/^(index |new file mode|deleted file mode|old mode|new mode|similarity index|rename from|copy from)/.test(line))
      continue;
    (current ?? start("")).lines.push(line);
  }
  return files;
}

function lineView(line: string, language: string, options: DiffViewOptions): HTMLElement {
  const kind = line.startsWith("@@")
    ? "hunk"
    : line.startsWith("+")
      ? "add"
      : line.startsWith("-")
        ? "del"
        : line.startsWith("\\")
          ? "note"
          : "ctx";
  const row = el("div", `diff-line ${kind}`);
  if (kind === "hunk" || kind === "note") {
    row.textContent = line;
    return row;
  }
  row.append(el("span", "diff-sign", line[0] ?? " "));
  const code = line.slice(1);
  const tokens = language ? options.tokens?.(code, language) : null;
  const body = el("span", "diff-code");
  if (tokens?.[0]) {
    for (const t of tokens[0]) {
      const span = el("span", undefined, t.content);
      if (t.color) span.style.color = t.color;
      body.append(span);
    }
  } else {
    body.textContent = code;
  }
  row.append(body);
  return row;
}

function fileView(path: string, lines: string[], open: boolean, options: DiffViewOptions): HTMLElement {
  const details = el("details", "diff-file");
  details.open = open;
  const added = lines.filter((l) => l.startsWith("+")).length;
  const removed = lines.filter((l) => l.startsWith("-")).length;
  const summary = el("summary");
  summary.append(
    el("span", "diff-path", path || "(patch)"),
    el("span", "diff-stat add", `+${added}`),
    el("span", "diff-stat del", `−${removed}`),
  );
  const body = el("div", "diff-body");
  const language = languageOf(path);
  for (const line of lines.slice(0, MAX_FILE_LINES)) body.append(lineView(line, language, options));
  if (lines.length > MAX_FILE_LINES)
    body.append(el("div", "diff-line note", `… ${lines.length - MAX_FILE_LINES} more lines`));
  details.append(summary, body);
  return details;
}

const OPERATION: Record<string, string> = { add: "A", modify: "M", delete: "D", move: "R", copy: "C" };

/** The built-in diff view. */
export function renderDiffView(diff: ToolCallDiff | V1Diff, element: HTMLElement, options: DiffViewOptions = {}): void {
  element.replaceChildren();
  element.classList.add("diff");
  if ("changes" in diff && Array.isArray(diff.changes)) {
    const list = el("ul", "diff-files");
    for (const change of diff.changes) {
      const item = el("li");
      const op = String(change.operation ?? "");
      item.append(el("span", `diff-op ${op}`, OPERATION[op] ?? op.slice(0, 1).toUpperCase()));
      const target =
        change.oldPath && change.path && change.oldPath !== change.path
          ? `${change.oldPath} → ${change.path}`
          : (change.path ?? change.oldPath ?? "");
      item.append(el("span", "diff-path", target));
      if (change.fileType && change.fileType !== "text") item.append(el("span", "diff-type", change.fileType));
      item.title = op;
      list.append(item);
    }
    if (diff.changes.length > 0) element.append(list);
    const text = diff.patch?.text;
    if (typeof text === "string" && text) {
      const files = splitPatch(text);
      const total = files.reduce((n, f) => n + f.lines.length, 0);
      for (const f of files) element.append(fileView(f.path, f.lines, total <= FOLD_LINES, options));
    }
    return;
  }
  // ACP v1: the old and new text, no patch.
  const v1 = diff as V1Diff;
  if (v1.oldText == null) {
    const lines = String(v1.newText ?? "")
      .split("\n")
      .map((l) => `+${l}`);
    element.append(fileView(v1.path, lines, lines.length <= FOLD_LINES, options));
    return;
  }
  const head = el("div", "diff-files");
  head.append(el("span", "diff-op modify", "M"), el("span", "diff-path", v1.path));
  element.append(head);
  for (const [label, text] of [
    ["Before", v1.oldText],
    ["After", v1.newText],
  ] as const) {
    const details = el("details", "diff-file");
    details.append(el("summary", undefined, label), el("pre", "diff-text", String(text ?? "")));
    element.append(details);
  }
}
