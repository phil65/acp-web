/**
 * A small view of a tool call's `diff` content: the changed files, and the patch when the agent
 * sends one (hunks, added and removed lines). It computes no diffs itself; of an ACP v1 agent's old
 * and new text it only leaves out what is the same at the start and the end. The text is untrusted
 * and only ever set as text.
 */
import type { ToolCallDiff } from "../client.js";
import type { CodeToken } from "./highlight.js";
import { visibleText } from "./visible.js";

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
  /**
   * For someone who has to agree to the change: nothing folded, shortened or left out (file modes
   * included), files without a patch say so, and invisible characters are marked.
   */
  complete?: boolean;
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

/**
 * Splits a git patch into files; headers count only between hunks (hunk sizes from `@@`). With
 * `complete`, header lines that the view does not show otherwise stay as notes.
 */
function splitPatch(patch: string, complete = false): PatchFile[] {
  const files: PatchFile[] = [];
  let current: PatchFile | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  const lines = (complete ? patch : patch.replace(/\r\n?/g, "\n")).split("\n");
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
    const inHeader = !(current as PatchFile | null)?.lines.some((l) => l.startsWith("@@"));
    if (line.startsWith("--- ")) {
      const file: PatchFile = current && inHeader ? current : start("");
      const from = headerPath(line, /^a\//);
      if (from === "/dev/null") continue;
      if (!file.path) file.path = from;
      else if (complete && file.path !== from) file.lines.push(`\\ ${line}`);
      continue;
    }
    if (line.startsWith("+++ ") && inHeader) {
      const to = headerPath(line, /^b\//);
      if (current && to !== "/dev/null") (current as PatchFile).path = to;
      continue;
    }
    const target = inHeader ? /^(?:rename|copy) to (.+)$/.exec(line) : null;
    if (target && current) {
      (current as PatchFile).path = unquote(target[1]!);
      continue;
    }
    if (
      /^(index |new file mode|deleted file mode|old mode|new mode|similarity index|rename from|copy from)/.test(line)
    ) {
      if (complete) (current ?? start("")).lines.push(`\\ ${line}`);
      continue;
    }
    (current ?? start("")).lines.push(line);
  }
  return files;
}

/** Unchanged lines shown before and after a change of a v1 diff. */
const CONTEXT_LINES = 3;

/**
 * An ACP v1 diff as patch lines: the lines that differ between the first and the last change,
 * with some context. The texts may be only a part of the file, so there are no line numbers.
 */
function textLines(oldText: string | null | undefined, newText: string): string[] {
  const split = (text: string) => (text === "" ? [] : text.split("\n"));
  const after = split(newText);
  if (oldText == null) return after.map((l) => `+${l}`);
  const before = split(oldText);
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < shorter - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  if (head === before.length && head === after.length) return ["\\ No change in the text"];
  const from = Math.max(0, head - CONTEXT_LINES);
  const rest = Math.max(0, tail - CONTEXT_LINES);
  const unchanged = (n: number) => (n > 0 ? [`\\ ${n} unchanged ${n === 1 ? "line" : "lines"}`] : []);
  return [
    ...unchanged(from),
    ...before.slice(from, head).map((l) => ` ${l}`),
    ...before.slice(head, before.length - tail).map((l) => `-${l}`),
    ...after.slice(head, after.length - tail).map((l) => `+${l}`),
    ...after.slice(after.length - tail, after.length - rest).map((l) => ` ${l}`),
    ...unchanged(rest),
  ];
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
    row.append(options.complete ? visibleText(line) : line);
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
    body.append(options.complete ? visibleText(code) : code);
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
  const name = el("span", "diff-path");
  name.append(options.complete ? visibleText(path || "(patch)") : path || "(patch)");
  summary.append(name, el("span", "diff-stat add", `+${added}`), el("span", "diff-stat del", `−${removed}`));
  const body = el("div", "diff-body");
  const language = languageOf(path);
  // Line ends of a CRLF file are only worth showing where they differ.
  const isText = (l: string) => /^[ +-]/.test(l);
  if (options.complete && lines.every((l) => !isText(l) || l.endsWith("\r")))
    lines = lines.map((l) => (isText(l) ? l.slice(0, -1) : l));
  if (options.complete) {
    for (const line of lines) body.append(lineView(line, "", options));
    details.append(summary, body);
    return details;
  }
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
  const { complete = false } = options;
  const v2 = "changes" in diff && Array.isArray(diff.changes) ? diff : null;
  const changes = v2 ? v2.changes : [];
  let files: PatchFile[] = [];
  const patch = v2?.patch?.text;
  if (typeof patch === "string" && patch) files = splitPatch(patch, complete);
  // ACP v1, as the agent sent it or as the compat layer passes it on: the old and new text.
  else if (typeof diff.newText === "string") {
    const path = v2 ? (changes[0]?.path ?? "") : (diff as V1Diff).path;
    files = [{ path, lines: textLines(diff.oldText, diff.newText) }];
  }
  if (changes.length > 0) {
    const list = el("ul", "diff-files");
    const shown = new Set(files.map((f) => f.path));
    for (const change of changes) {
      const item = el("li");
      const op = String(change.operation ?? "");
      item.append(el("span", `diff-op ${op}`, OPERATION[op] ?? op.slice(0, 1).toUpperCase()));
      const target =
        change.oldPath && change.path && change.oldPath !== change.path
          ? `${change.oldPath} → ${change.path}`
          : (change.path ?? change.oldPath ?? "");
      const path = el("span", "diff-path");
      path.append(complete ? visibleText(target) : target);
      item.append(path);
      if (change.fileType && change.fileType !== "text") item.append(el("span", "diff-type", change.fileType));
      if (complete && !shown.has(change.path ?? "")) item.append(el("span", "diff-type", "(the agent sent no lines)"));
      item.title = op;
      list.append(item);
    }
    element.append(list);
  }
  const total = files.reduce((n, f) => n + f.lines.length, 0);
  for (const f of files) element.append(fileView(f.path, f.lines, complete || total <= FOLD_LINES, options));
}
