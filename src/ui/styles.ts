/**
 * The chat's stylesheet (inside its shadow root). Every color, font and radius comes from a
 * `--acp-chat-*` custom property; set them on the host element (or any ancestor) to restyle the
 * chat. Unset ones fall back to the light or dark defaults (`theme`, else `prefers-color-scheme`).
 */

const LIGHT = `
  --_bg: var(--acp-chat-bg, #ffffff);
  --_surface: var(--acp-chat-surface, #f5f6f8);
  --_field: var(--acp-chat-field, #ffffff);
  --_border: var(--acp-chat-border, #e2e5ea);
  --_text: var(--acp-chat-text, #1b1f24);
  --_muted: var(--acp-chat-muted, #626b78);
  --_accent: var(--acp-chat-accent, #2563eb);
  --_accent-text: var(--acp-chat-accent-text, #ffffff);
  --_link: var(--acp-chat-link, var(--_accent));
  --_ok: var(--acp-chat-ok, #16a34a);
  --_warn: var(--acp-chat-warn, #b45309);
  --_danger: var(--acp-chat-danger, #dc2626);
  --_code-bg: var(--acp-chat-code-bg, #f2f4f7);
  --_user-bg: var(--acp-chat-user-bg, color-mix(in srgb, var(--_accent) 9%, var(--_bg)));
  --_shadow: var(--acp-chat-shadow, 0 1px 2px rgb(16 24 40 / 6%));
  color-scheme: light;
`;

const DARK = `
  --_bg: var(--acp-chat-bg, #111418);
  --_surface: var(--acp-chat-surface, #181c22);
  --_field: var(--acp-chat-field, #0c0f13);
  --_border: var(--acp-chat-border, #29303a);
  --_text: var(--acp-chat-text, #e5e8ec);
  --_muted: var(--acp-chat-muted, #8c96a4);
  --_accent: var(--acp-chat-accent, #4f8dff);
  --_accent-text: var(--acp-chat-accent-text, #ffffff);
  --_link: var(--acp-chat-link, #8ab4ff);
  --_ok: var(--acp-chat-ok, #22c55e);
  --_warn: var(--acp-chat-warn, #f59e0b);
  --_danger: var(--acp-chat-danger, #f87171);
  --_code-bg: var(--acp-chat-code-bg, #0b0e12);
  --_user-bg: var(--acp-chat-user-bg, color-mix(in srgb, var(--_accent) 16%, var(--_bg)));
  --_shadow: var(--acp-chat-shadow, none);
  color-scheme: dark;
`;

export const CHAT_CSS = `
:host {
  ${LIGHT}
  --_font: var(--acp-chat-font, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  --_mono: var(--acp-chat-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  --_size: var(--acp-chat-font-size, 13px);
  --_radius: var(--acp-chat-radius, 10px);
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  background: var(--_bg);
  color: var(--_text);
  font: var(--_size) / 1.5 var(--_font);
}
:host([data-theme="dark"]) { ${DARK} }
@media (prefers-color-scheme: dark) {
  :host(:not([data-theme="light"])) { ${DARK} }
}
:host([closable]:not([open])) { display: none !important; }
:host([hidden]) { display: none !important; }

* { box-sizing: border-box; }
[hidden] { display: none !important; }
button, input, select, textarea { font: inherit; color: inherit; }
button {
  cursor: pointer;
  background: var(--_field);
  border: 1px solid var(--_border);
  border-radius: 7px;
  padding: 4px 10px;
  line-height: 1.4;
}
button:hover:not(:disabled) { border-color: color-mix(in srgb, var(--_accent) 55%, var(--_border)); }
button:disabled { opacity: 0.55; cursor: default; }
button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, summary:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--_accent) 70%, transparent);
  outline-offset: 1px;
}
button.primary { background: var(--_accent); border-color: var(--_accent); color: var(--_accent-text); font-weight: 500; }
button.primary:hover:not(:disabled) { filter: brightness(1.07); }
button.ghost { background: transparent; border-color: transparent; color: var(--_muted); }
button.ghost:hover:not(:disabled) { color: var(--_text); background: var(--_surface); border-color: transparent; }
button.ghost[aria-pressed="true"], button.ghost[aria-pressed="true"]:hover:not(:disabled) { color: var(--_accent); background: color-mix(in srgb, var(--_accent) 12%, transparent); }
button.link { background: none; border: none; padding: 0 2px; color: var(--_link); }
button.link:hover { text-decoration: underline; }
.muted { color: var(--_muted); }
.small { font-size: 0.88em; }

.header {
  display: flex; align-items: center; gap: 8px;
  padding: 9px 10px 9px 14px;
  border-bottom: 1px solid var(--_border);
}
/* One line: a badge that doesn't fit wraps out of sight. */
.title {
  display: flex; flex-wrap: wrap; align-items: center; gap: 7px; min-width: 0; flex: 1; font-weight: 600;
  height: 1.5em; overflow: hidden;
}
.title-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.badge {
  font: 500 10.5px/1 var(--_mono); padding: 3px 6px; border-radius: 999px;
  color: var(--_link); border: 1px solid color-mix(in srgb, var(--_accent) 35%, transparent);
  background: color-mix(in srgb, var(--_accent) 10%, transparent);
}
.header-actions { display: flex; align-items: center; gap: 2px; }
.header-actions button { padding: 3px 8px; font-size: 0.92em; }

.conn {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 14px; font-size: 0.88em;
  border-bottom: 1px solid var(--_border); background: var(--_surface);
}
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--_muted); flex-shrink: 0; }
.dot.ok { background: var(--_ok); }
.dot.warn { background: var(--_warn); }
.conn-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--_muted); }

.options {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px;
  padding: 6px 14px; font-size: 0.88em; border-bottom: 1px solid var(--_border);
}
.option { display: flex; align-items: center; gap: 6px; color: var(--_muted); min-width: 0; }
.option select {
  max-width: 190px; background: var(--_field); border: 1px solid var(--_border);
  border-radius: 6px; padding: 2px 4px; color: var(--_text);
}
.option input { accent-color: var(--_accent); margin: 0; }
.option-status { flex-basis: 100%; color: var(--_warn); }
.model-facts {
  flex-basis: 100%; color: var(--_muted); font-size: 0.94em; line-height: 1.4; text-wrap: pretty;
  overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere;
}

.settings {
  display: flex; flex-direction: column; gap: 10px;
  padding: 12px 14px; max-height: 60%; overflow-y: auto;
  border-bottom: 1px solid var(--_border); background: var(--_surface);
}
.field { display: flex; flex-direction: column; gap: 4px; }
.field > span { font-size: 0.88em; color: var(--_muted); }
.field input, .field select {
  width: 100%; padding: 6px 8px; border-radius: 7px;
  background: var(--_field); border: 1px solid var(--_border); color: var(--_text);
}
.hint {
  display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; font-size: 0.88em;
  color: var(--_muted); border: 1px solid var(--_border); border-radius: 8px; background: var(--_field);
}
.hint code {
  display: block; padding: 6px 8px; border-radius: 6px; word-break: break-all;
  font: 11.5px/1.45 var(--_mono); background: var(--_code-bg); color: var(--_text);
}
.row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.settings-footer { display: flex; justify-content: flex-end; gap: 6px; }

.messages {
  flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
  display: flex; flex-direction: column; gap: 12px; padding: 14px;
}
/* The log in the place of the messages (\`debug\`): what needs the user's eye stays, below it. */
.log { flex: 1; min-height: 90px; display: flex; flex-direction: column; }
.messages.below-log { flex: 0 1 auto; max-height: 60%; border-top: 1px solid var(--_border); }
.messages.below-log > :not(.permissions, .error) { display: none !important; }
.empty { margin: auto 0; padding: 4px 2px; }
.empty-title { font-weight: 600; font-size: 1.08em; margin-bottom: 4px; }
.empty p { margin: 0; color: var(--_muted); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
.chip {
  text-align: left; font-size: 0.9em; padding: 6px 10px; border-radius: 999px;
  background: var(--_surface); border-color: var(--_border);
}

.msg { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.msg-user {
  align-self: flex-end; max-width: 88%;
  padding: 8px 12px; border-radius: var(--_radius) var(--_radius) 3px var(--_radius);
  background: var(--_user-bg); border: 1px solid color-mix(in srgb, var(--_accent) 22%, transparent);
}
.msg-user .text { white-space: pre-wrap; overflow-wrap: anywhere; }
.msg-pending { opacity: 0.65; }
.msg-assistant { align-self: stretch; }
.msg-tag { font-size: 0.82em; color: var(--_muted); display: flex; gap: 6px; align-items: center; }
.context-chip {
  align-self: flex-start; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 0.82em; padding: 1px 8px; border-radius: 999px; color: var(--_muted);
  border: 1px solid var(--_border); background: var(--_bg);
}
.thumbs { display: flex; flex-wrap: wrap; gap: 6px; }
button.image { display: block; max-width: 100%; padding: 0; border: none; background: none; cursor: zoom-in; }
.thumbs img, .gallery img {
  display: block; max-width: 100%; max-height: 180px; border-radius: 7px;
  border: 1px solid var(--_border); background: #fff;
}
.thumbs img { max-height: 90px; }
.meta { font-size: 0.8em; color: var(--_muted); }
.note { font-size: 0.9em; color: var(--_muted); font-style: italic; }

details.thought { border-left: 2px solid var(--_border); padding-left: 10px; color: var(--_muted); }
details.thought summary { cursor: pointer; font-size: 0.9em; user-select: none; }
details.thought pre { white-space: pre-wrap; margin: 6px 0 0; font: 0.92em/1.5 var(--_font); max-height: 220px; overflow-y: auto; }

.tools { display: flex; flex-direction: column; gap: 6px; }
.tools:empty { display: none; }
.tool {
  border: 1px solid var(--_border); border-radius: 8px; background: var(--_surface);
  font-size: 0.9em; overflow: hidden;
}
.tool-details > summary {
  display: flex; align-items: center; gap: 8px; padding: 5px 10px; cursor: pointer; list-style: none;
}
.tool-details > summary::-webkit-details-marker { display: none; }
.tool-details > summary::after { content: "▸"; color: var(--_muted); font-size: 0.85em; transition: transform 0.15s; }
.tool-details[open] > summary::after { transform: rotate(90deg); }
.tool-custom, .tool > .gallery { padding: 0 10px 8px; }
.tool-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--_mono); font-size: 0.95em; }
.status {
  width: 16px; height: 16px; flex-shrink: 0; border-radius: 50%;
  display: inline-grid; place-items: center; font-size: 10px; line-height: 1;
  color: var(--_muted); border: 1.5px solid currentColor;
}
.status.pending, .status.in_progress { border-color: color-mix(in srgb, var(--_accent) 30%, transparent); border-top-color: var(--_accent); animation: spin 0.9s linear infinite; animation-play-state: var(--_spin, running); }
.status.waiting { color: var(--_warn); }
.status.completed { color: var(--_ok); }
.status.failed { color: var(--_danger); }
@keyframes spin { to { transform: rotate(360deg); } }
.tool-about { color: var(--_muted); }
.tool-about:empty { display: none; }
/* A subagent: a card like a tool call's, with its own conversation in it. */
.subagent { display: flex; align-items: flex-start; font-size: 1em; }
.subagent > .tool-details { flex: 1; min-width: 0; }
.subagent > .tool-details > summary { padding: 7px 10px; font-size: 0.95em; }
.subagent-name { flex-shrink: 0; max-width: 60%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.subagent-doing { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--_muted); font-size: 0.92em; }
.subagent-stop { margin: 4px 6px 4px 0; padding: 2px 8px; font-size: 0.85em; }
.subagent-body { padding: 2px 10px 10px; display: flex; flex-direction: column; gap: 8px; }
.subagent-about { color: var(--_muted); font-size: 0.92em; }
.subagent-log { display: flex; flex-direction: column; gap: 10px; padding-left: 10px; border-left: 2px solid var(--_border); min-width: 0; }
.subagent-log:empty { display: none; }
.msg-session { color: var(--_muted); font-size: 0.9em; }
.msg-session summary { cursor: pointer; user-select: none; }
.msg-session .md { margin-top: 6px; max-height: 320px; overflow-y: auto; color: var(--_text); }
.tool-body { padding: 0 10px 8px; display: flex; flex-direction: column; gap: 6px; }
.tool-body pre {
  margin: 0; max-height: 200px; overflow: auto; padding: 6px 8px; border-radius: 6px;
  font: 11.5px/1.45 var(--_mono); background: var(--_code-bg); white-space: pre-wrap; word-break: break-word;
}
/* The page of a tool (MCP Apps), which sets its height itself. */
.tool-app { display: block; width: 100%; height: 150px; border: 0; border-top: 1px solid var(--_border); background: var(--_bg); }
.gallery { display: flex; flex-wrap: wrap; gap: 6px; }
.gallery:empty, .tool-custom:empty { display: none; }

.activity { display: flex; align-items: center; gap: 8px; color: var(--_muted); font-size: 0.9em; }
.dots { display: inline-flex; gap: 3px; }
.dots i { width: 5px; height: 5px; border-radius: 50%; background: currentColor; animation: blink 1.2s infinite both; }
.dots i:nth-child(2) { animation-delay: 0.2s; }
.dots i:nth-child(3) { animation-delay: 0.4s; }
@keyframes blink { 0%, 80%, 100% { opacity: 0.25; } 40% { opacity: 1; } }

.permission {
  display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border-radius: var(--_radius);
  border: 1px solid color-mix(in srgb, var(--_warn) 50%, var(--_border));
  background: color-mix(in srgb, var(--_warn) 7%, var(--_bg));
}
/* One scroll area for all of the request, so that the buttons stay in view. Nothing in it is cut:
   long lines wrap, and code reads in the order it was sent whatever its script. */
.permission-body { display: flex; flex-direction: column; gap: 8px; max-height: min(420px, 50vh); overflow: auto; }
.permission-title { font-weight: 600; white-space: pre-wrap; overflow-wrap: anywhere; }
.permission-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.permission pre {
  margin: 0; padding: 6px 8px; border-radius: 6px; flex-shrink: 0;
  font: 11.5px/1.45 var(--_mono); background: var(--_code-bg); white-space: pre-wrap; overflow-wrap: anywhere;
}
.permission pre, .permission .diff-path, .permission .diff-code { direction: ltr; unicode-bidi: bidi-override; }
.permission .diff-body { max-height: none; }
.permission .diff-line { white-space: pre-wrap; overflow-wrap: anywhere; min-width: 0; }
.permission .diff-path { white-space: pre-wrap; overflow-wrap: anywhere; }
.hidden-char {
  padding: 0 3px; border-radius: 3px; font: 0.85em var(--_mono); color: var(--_text);
  background: color-mix(in srgb, var(--_warn) 35%, transparent);
}
.permission .row button.allow { border-color: var(--_ok); }
.permission .row button.reject { border-color: color-mix(in srgb, var(--_danger) 60%, var(--_border)); }
.notice {
  padding: 8px 12px; border-radius: 8px; font-size: 0.92em;
  color: var(--_text); border: 1px solid color-mix(in srgb, var(--_warn) 45%, transparent);
  background: color-mix(in srgb, var(--_warn) 8%, var(--_bg));
}
.agent-notice { display: flex; align-items: flex-start; gap: 8px; overflow-wrap: anywhere; }
.agent-notice .notice-text { flex: 1; min-width: 0; }
.agent-notice .notice-close { padding: 0 6px; line-height: 1.3; }
.agent-notice[data-severity="info"] {
  border-color: var(--_border); background: var(--_field);
}
.agent-notice[data-severity="error"] {
  border-color: color-mix(in srgb, var(--_danger) 40%, transparent);
  background: color-mix(in srgb, var(--_danger) 7%, var(--_bg));
}
.compaction {
  color: var(--_muted); font-size: 0.9em; padding: 2px 0;
  border-top: 1px dashed var(--_border); border-bottom: 1px dashed var(--_border);
}
.compaction[data-status="failed"] { color: var(--_danger); }
.compaction summary { cursor: pointer; user-select: none; }
.compaction .md { margin-top: 6px; max-height: 320px; overflow-y: auto; color: var(--_text); }
.error {
  padding: 8px 12px; border-radius: 8px; font-size: 0.92em; overflow-wrap: anywhere;
  color: var(--_danger); border: 1px solid color-mix(in srgb, var(--_danger) 40%, transparent);
  background: color-mix(in srgb, var(--_danger) 7%, var(--_bg));
}

.context-bar {
  padding: 5px 14px; font-size: 0.86em; color: var(--_muted);
  border-top: 1px solid var(--_border); background: var(--_surface);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.composer { position: relative; display: flex; flex-direction: column; gap: 6px; padding: 10px 12px 12px; border-top: 1px solid var(--_border); }
.composer.drag-over {
  background: color-mix(in srgb, var(--_accent) 7%, var(--_bg));
  box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--_accent) 55%, transparent);
}

/* The composer's "/" (prompts, commands) and "@" (resources) menu, above the input. */
.menu {
  position: absolute; left: 12px; right: 12px; bottom: calc(100% - 6px); z-index: 5;
  max-height: min(280px, 60vh); overflow-y: auto; padding: 4px;
  background: var(--_bg); border: 1px solid var(--_border); border-radius: var(--_radius);
  box-shadow: 0 8px 24px rgb(16 24 40 / 14%);
}
.menu-item {
  display: grid; grid-template-columns: auto 1fr auto; column-gap: 8px; align-items: baseline;
  padding: 6px 8px; border-radius: 7px; cursor: pointer;
}
.menu-item.active { background: color-mix(in srgb, var(--_accent) 12%, var(--_bg)); }
.menu-name { font-family: var(--_mono); font-size: 0.95em; font-weight: 600; white-space: nowrap; }
.menu-hint {
  font-family: var(--_mono); font-size: 0.85em; color: var(--_muted);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
}
.menu-tag {
  grid-column: 3; font-size: 0.75em; padding: 0 6px; border-radius: 999px; white-space: nowrap;
  color: var(--_muted); border: 1px solid var(--_border);
}
.menu-tag.page, .menu-tag.resource { color: var(--_accent); border-color: color-mix(in srgb, var(--_accent) 40%, transparent); }
.menu-desc { grid-column: 1 / -1; font-size: 0.86em; color: var(--_muted); overflow-wrap: anywhere; }

/* Arguments of a page prompt, asked for in the composer. */
.prompt-args {
  display: flex; flex-direction: column; gap: 8px; padding: 10px;
  border: 1px solid var(--_border); border-radius: var(--_radius); background: var(--_surface);
}
.prompt-args-head { display: flex; flex-direction: column; gap: 2px; }
.prompt-args .row { display: flex; gap: 6px; justify-content: flex-end; }
.prompt-args input[aria-invalid] { border-color: var(--_danger); }

/* Images attached to the next message (pasted, dropped, or picked). */
.img-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.img-chips[hidden] { display: none; }
.img-chip {
  position: relative; display: inline-flex; width: 52px; height: 52px;
  border-radius: 8px; overflow: hidden; border: 1px solid var(--_border); background: var(--_field);
}
.img-thumb {
  border: none; background: none; padding: 0; width: 100%; height: 100%;
  display: block; cursor: zoom-in;
}
.img-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.img-remove {
  position: absolute; top: 2px; right: 2px; width: 18px; height: 18px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--_border); border-radius: 999px; font-size: 10px; line-height: 1;
  background: color-mix(in srgb, var(--_bg) 88%, transparent); color: var(--_text);
}
.img-remove:hover:not(:disabled) { color: var(--_danger); border-color: var(--_danger); }

/* Resources and files attached to the next message, and the ones a sent message carries. */
.res-chips, .res-list { display: flex; flex-wrap: wrap; gap: 6px; }
.res-chips[hidden] { display: none; }
.res-chip {
  display: inline-flex; align-items: center; gap: 4px; max-width: 100%;
  font-size: 0.85em; padding: 1px 4px 1px 9px; border-radius: 999px;
  color: var(--_text); background: var(--_bg);
  border: 1px solid color-mix(in srgb, var(--_accent) 35%, var(--_border));
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.res-list .res-chip { padding-right: 9px; }
.res-chip::before { content: "@"; color: var(--_accent); font-family: var(--_mono); }
.res-chip.file-chip::before { content: ""; }
.res-name { overflow: hidden; text-overflow: ellipsis; }
.res-remove { border: none; background: none; padding: 0 4px; font-size: 0.9em; line-height: 1.3; color: var(--_muted); border-radius: 999px; }
.res-remove:hover:not(:disabled) { color: var(--_danger); }
.attach-btn { padding: 3px 9px; font-size: 0.9em; }
.attach-btn[hidden] { display: none; }
.composer textarea {
  width: 100%; resize: none; min-height: 44px; max-height: 200px; padding: 8px 10px;
  border-radius: var(--_radius); border: 1px solid var(--_border); background: var(--_field); color: var(--_text);
  line-height: 1.45;
}
.composer textarea:focus { border-color: color-mix(in srgb, var(--_accent) 60%, var(--_border)); outline: none; }
.composer-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.composer-extras { display: flex; align-items: center; gap: 10px; min-width: 0; flex-wrap: wrap; font-size: 0.88em; color: var(--_muted); }
.attach { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; white-space: nowrap; }
.attach input { accent-color: var(--_accent); margin: 0; }
.usage { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.usage-page { color: inherit; text-decoration: none; margin-left: -6px; }
.usage-page:hover { color: var(--_accent); }
.usage-page[hidden] { display: none; }
.voice { padding: 6px 10px; border-radius: var(--_radius); background: var(--_surface); font-size: 0.92em; max-height: 6em; overflow-y: auto; }
.voice[hidden] { display: none; }
.composer-actions { display: flex; gap: 6px; flex-shrink: 0; }

.lightbox {
  width: 100%; height: 100%; max-width: none; max-height: none; margin: 0; border: none;
  background: rgb(0 0 0 / 72%); cursor: zoom-out; padding: 24px;
}
.lightbox[open] { display: flex; align-items: center; justify-content: center; }
.lightbox::backdrop { background: none; }
.lightbox button { position: absolute; top: 12px; right: 12px; background: var(--_field); color: var(--_text); }
.lightbox img { max-width: 100%; max-height: 100%; border-radius: 8px; background: #fff; box-shadow: 0 10px 40px rgb(0 0 0 / 45%); }

/* Diffs (tool call \`diff\` content). */
.tool-diffs { display: flex; flex-direction: column; gap: 6px; padding: 0 10px 8px; }
.tool-diffs:empty { display: none; }
.diff { display: flex; flex-direction: column; gap: 4px; }
.diff-files { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; font: 11.5px/1.5 var(--_mono); }
.diff-files li, div.diff-files { display: flex; align-items: center; gap: 6px; min-width: 0; }
.diff-op {
  flex-shrink: 0; width: 16px; text-align: center; border-radius: 4px; font-weight: 600; font-size: 10.5px;
  color: var(--_muted); background: var(--_code-bg);
}
.diff-op.add { color: var(--_ok); }
.diff-op.delete { color: var(--_danger); }
.diff-op.modify, .diff-op.move, .diff-op.copy { color: var(--_warn); }
.diff-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.diff-type { color: var(--_muted); }
.diff-file { border: 1px solid var(--_border); border-radius: 6px; overflow: hidden; background: var(--_code-bg); }
.diff-file > summary {
  display: flex; align-items: center; gap: 8px; padding: 3px 8px; cursor: pointer;
  font: 11.5px/1.6 var(--_mono); background: var(--_surface);
}
.diff-file > summary .diff-path { flex: 1; }
.diff-stat { font-size: 10.5px; }
.diff-stat.add { color: var(--_ok); }
.diff-stat.del { color: var(--_danger); }
.diff-body { overflow: auto; max-height: 360px; font: 11.5px/1.5 var(--_mono); }
.diff-line { white-space: pre; padding: 0 8px; min-width: max-content; }
.diff-line.add { background: color-mix(in srgb, var(--_ok) 14%, transparent); }
.diff-line.del { background: color-mix(in srgb, var(--_danger) 14%, transparent); }
.diff-line.hunk { color: var(--_muted); background: color-mix(in srgb, var(--_accent) 9%, transparent); }
.diff-line.note { color: var(--_muted); font-style: italic; }
.diff-sign { display: inline-block; width: 1.2em; color: var(--_muted); user-select: none; }
.diff-line.add .diff-sign { color: var(--_ok); }
.diff-line.del .diff-sign { color: var(--_danger); }

/* Markdown (words' DOM renderer: data-markdown="…" elements). */
.md { overflow-wrap: anywhere; }
.md[data-markdown-fallback] { white-space: pre-wrap; }
.md > :first-child { margin-top: 0; }
.md > :last-child { margin-bottom: 0; }
.md p, .md ul, .md ol, .md blockquote, .md table, .md [data-markdown="code-block"], .md hr { margin: 0 0 0.7em; }
.md h1, .md h2, .md h3, .md h4, .md h5, .md h6 { margin: 1em 0 0.45em; line-height: 1.3; font-weight: 600; }
.md h1 { font-size: 1.3em; }
.md h2 { font-size: 1.18em; }
.md h3 { font-size: 1.06em; }
.md h4, .md h5, .md h6 { font-size: 1em; }
.md ul, .md ol { padding-left: 1.4em; }
.md li { margin: 0.15em 0; }
.md li > ul, .md li > ol, .md li > p { margin: 0.15em 0; }
.md input[type="checkbox"] { margin: 0 0.4em 0 0; vertical-align: -1px; accent-color: var(--_accent); }
.md a { color: var(--_link); text-decoration: underline; text-underline-offset: 2px; }
.md a:not([href]) { color: inherit; text-decoration: none; }
.md blockquote { padding: 0 0 0 10px; border-left: 3px solid var(--_border); color: var(--_muted); margin-left: 0; margin-right: 0; }
.md hr { border: none; border-top: 1px solid var(--_border); }
.md img { max-width: 100%; border-radius: 6px; }
.md code { font-family: var(--_mono); font-size: 0.92em; }
.md :not(pre) > code { padding: 0.1em 0.35em; border-radius: 4px; background: var(--_code-bg); border: 1px solid var(--_border); }
.md table { display: block; overflow-x: auto; border-collapse: collapse; font-size: 0.95em; max-width: 100%; }
.md th, .md td { border: 1px solid var(--_border); padding: 4px 9px; text-align: left; }
.md th { background: var(--_surface); font-weight: 600; }
.md [data-markdown="code-block"] { border: 1px solid var(--_border); border-radius: 8px; background: var(--_code-bg); overflow: hidden; }
.md [data-markdown="code-header"] {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 3px 6px 3px 10px; font: 11px/1.6 var(--_mono); color: var(--_muted);
  border-bottom: 1px solid var(--_border);
}
.md [data-markdown="code-header"] button { font-size: 11px; padding: 1px 7px; background: transparent; }
.md pre { margin: 0; padding: 8px 10px; overflow-x: auto; font: 12px/1.5 var(--_mono); }
.md pre code { font-size: inherit; white-space: pre; }
.md [data-markdown="caret"] {
  display: inline-block; width: 0.5em; height: 1em; margin-left: 2px; vertical-align: text-bottom;
  background: currentColor; opacity: 0.6; animation: blink 1s steps(2) infinite;
}
.md [data-markdown-incomplete] { opacity: 0.85; }

@media (prefers-reduced-motion: reduce) {
  .status, .dots i, .md [data-markdown="caret"] { animation: none !important; }
}
`;
