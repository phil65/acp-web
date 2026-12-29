import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import type { App as AppClass } from "@modelcontextprotocol/ext-apps/app-with-deps";
import type { JsonRpcMessage, McpHandlerLike } from "../src/index.js";
import type { AcpChat, AcpChatOptions, PageTool } from "../src/ui/index.js";

GlobalRegistrator.register({ url: "https://demo.example/" });
afterAll(() => GlobalRegistrator.unregister());

const { createMemoryTransportPair, toolsFromMcpHandler } = await import("../src/index.js");
const { createPageToolServer, mountAcpChat } = await import("../src/ui/index.js");
// The official SDK's side of a page, against the chat's side.
const { App } = (await import("@modelcontextprotocol/ext-apps/app-with-deps")) as { App: typeof AppClass };

/** JSON in the shape that a test expects. */
type Json = ReturnType<JSON["parse"]>;
type Msg = { id?: number | string; method?: string; params?: Json; result?: Json; error?: Json };

const until = async (cond: () => unknown, ms = 3000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** A chat with an agent that takes MCP over ACP, in a session `s` with one message sent. */
async function chatWith(options: AcpChatOptions) {
  const received: Msg[] = [];
  let send = (_: object) => {};
  const el = document.createElement("div");
  document.body.append(el);
  const chat = mountAcpChat(el, {
    createTransport: () => {
      const [client, side] = createMemoryTransportPair();
      send = (m) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
      side.onMessage((raw) => {
        const msg = raw as Msg;
        received.push(msg);
        const { id, method } = msg;
        const capabilities = { session: { mcp: { acp: {} }, resume: {} } };
        if (method === "initialize")
          send({ id, result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities } });
        if (method === "session/new") send({ id, result: { sessionId: "s" } });
        if (method === "session/prompt") send({ id, result: { messageId: "u" } });
      });
      return client;
    },
    modes: ["http"],
    defaultSettings: { httpUrl: "https://agent.example/" },
    storage: null,
    ...options,
  });
  void chat.send("hi"); // the turn goes on
  await until(() => received.some((m) => m.method === "session/prompt"));
  const servers = received.find((m) => m.method === "session/new")!.params!.mcpServers as Record<string, string>[];
  let seq = 0;
  /** An MCP request of the agent; resolves with the ACP answer. */
  const mcp = async (method: string, params: object, ids: object = {}, server = servers[0]!.name) => {
    const id = `mcp-${++seq}`;
    const { serverId } = servers.find((s) => s.name === server)!;
    send({ id, method: "mcp/message", params: { serverId, requestId: id, method, params, ...ids } });
    await until(() => received.some((m) => m.id === id));
    return received.find((m) => m.id === id)!;
  };
  const up = (sessionId: string, sessionUpdate: string, fields: object) =>
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
  const report = (toolCallId: string, status: string, sessionId = "s") =>
    up(sessionId, "tool_call_update", { toolCallId, title: toolCallId, status });
  return { chat, root: chat.shadowRoot, received, mcp, up, report };
}

const frames = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLIFrameElement>("iframe.tool-app"));
async function frameIn(root: ParentNode): Promise<HTMLIFrameElement> {
  await until(() => frames(root).length === 1);
  return frames(root)[0]!;
}

/** Plays the page in `frame`: `say` is its `parent.postMessage`, `got` what the chat posts to it. */
function pageIn(frame: HTMLIFrameElement) {
  const got: Msg[] = [];
  let hear = (_: Msg) => {};
  const inner = frame.contentWindow!;
  inner.postMessage = ((message: Msg) => {
    got.push(structuredClone(message));
    queueMicrotask(() => hear(structuredClone(message)));
  }) as typeof inner.postMessage;
  const say = (message: object, source: unknown = inner) =>
    void window.dispatchEvent(
      new MessageEvent("message", { data: structuredClone({ jsonrpc: "2.0", ...message }), source: source as Window }),
    );
  let seq = 0;
  const ask = async (method: string, params: object = {}) => {
    const id = `page-${++seq}`;
    say({ id, method, params });
    await until(() => got.some((m) => m.id === id));
    return got.find((m) => m.id === id)!;
  };
  /** The official `App` in the page, connected. */
  const connect = async () => {
    const app = new App({ name: "page", version: "1" }, {}, { autoResize: false });
    const seen: Record<string, unknown>[] = [];
    app.ontoolinput = ({ arguments: input }) => void seen.push({ input });
    app.ontoolresult = (result) => void seen.push({ result });
    app.ontoolcancelled = ({ reason }) => void seen.push({ cancelled: reason });
    const transport = {
      onmessage: undefined as ((message: Msg) => void) | undefined,
      start: async () => void (hear = (message) => transport.onmessage?.(message)),
      send: async (message: object) => say(message),
      close: async () => {},
    };
    await app.connect(transport as never);
    return { app, seen };
  };
  return { got, say, ask, connect };
}

const chart = (more: Partial<PageTool> = {}): PageTool => ({
  name: "chart",
  handler: ({ month }) => ({ rows: [1, 2], month }),
  ui: "<!doctype html><title>Chart</title>",
  ...more,
});
const ids = { sessionId: "s", toolCallId: "t1" };

/** The agent calls `chart`, reports it, and the page is there. */
async function shown(options: AcpChatOptions = { tools: [chart()] }) {
  const all = await chatWith(options);
  all.report("t1", "in_progress");
  await all.mcp("tools/call", { name: "chart", arguments: { month: "May" } }, ids);
  const frame = await frameIn(all.root);
  return { ...all, frame, page: pageIn(frame) };
}

describe("the page of a tool (MCP Apps)", () => {
  test("a page tool names its page, and the agent doesn't see the tools for pages only", async () => {
    const save: PageTool = { name: "save", handler: () => "ok", ui: { visibility: ["app"] } };
    const { chat, mcp } = await chatWith({
      tools: [chart({ annotations: { readOnlyHint: true } }), save],
    });
    const { tools } = (await mcp("tools/list", {})).result.result;
    expect(tools).toEqual([
      {
        name: "chart",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
        _meta: { ui: { resourceUri: "ui://page/chart" } },
      },
    ]);
    expect((await mcp("resources/list", {})).result.result.resources).toEqual([]);
    expect((await mcp("resources/read", { uri: "ui://page/chart" })).result.result.contents).toEqual([
      { uri: "ui://page/chart", mimeType: "text/html;profile=mcp-app", text: "<!doctype html><title>Chart</title>" },
    ]);
    expect((await mcp("tools/call", { name: "save" }, ids)).result.error).toEqual({
      code: -32602,
      message: "Unknown tool: save",
    });
    // Also when the agent never asked for the list.
    chat.destroy();
    const again = await chatWith({ tools: [save] });
    expect((await again.mcp("tools/call", { name: "save" }, ids)).result.error.code).toBe(-32602);
    again.chat.destroy();
  });

  test("a server hears that its client shows pages", async () => {
    const seen: Msg[] = [];
    const server: McpHandlerLike = {
      handleRequest: async (req) => {
        seen.push(req as Msg);
        return { jsonrpc: "2.0", id: req.id ?? null, result: { tools: [] } };
      },
    };
    const { chat, mcp } = await chatWith({ mcpServers: { cad: server } });
    const extensions = { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } };
    await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: { roots: {} } });
    expect(seen.at(-1)!.params).toEqual({ protocolVersion: "2025-06-18", capabilities: { roots: {}, extensions } });
    const capabilities = "io.modelcontextprotocol/clientCapabilities";
    await mcp("tools/list", { _meta: { [capabilities]: { extensions: { other: {} } }, progressToken: 1 } });
    expect(seen.at(-1)!.params!._meta).toEqual({
      [capabilities]: { extensions: { other: {}, ...extensions } },
      progressToken: 1,
    });
    await mcp("tools/list", {});
    expect(seen.at(-1)!.params).toEqual({});
    chat.destroy();
  });

  test("the official App gets the input, the whole result and the host context", async () => {
    let finish = (_: object) => {};
    const handler = () => new Promise<Json>((resolve) => (finish = resolve));
    const { chat, mcp, report, root } = await chatWith({ tools: [chart({ handler })], theme: "dark" });
    chat.element.style.setProperty("color-scheme", "dark");
    report("t1", "in_progress");
    const called = mcp("tools/call", { name: "chart", arguments: { month: "May" } }, ids);
    const frame = await frameIn(root);
    expect(frame.closest<HTMLElement>(".tool")!.dataset.tool).toBe("t1");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    const page = pageIn(frame);
    page.say({ method: "ui/notifications/sandbox-proxy-ready", params: {} });
    await tick();
    expect(page.got).toEqual([]);
    const { app, seen } = await page.connect();
    await until(() => seen.length === 1);
    expect(seen).toEqual([{ input: { month: "May" } }]);
    expect(app.getHostVersion()?.name).toBe("acp-web");
    expect(app.getHostCapabilities()).toMatchObject({ openLinks: {}, serverTools: {}, message: { text: {} } });
    expect(app.getHostContext()).toMatchObject({
      toolInfo: { tool: { name: "chart" } },
      theme: "dark",
      displayMode: "inline",
      containerDimensions: { maxHeight: 800 },
    });
    const result = {
      content: [{ type: "text", text: "2 rows" }],
      structuredContent: { rows: [1, 2] },
      _meta: { source: "x" },
    };
    finish(result);
    expect((await called).result.result).toEqual(result);
    await until(() => seen.length === 2);
    expect(seen[1]).toEqual({ result });

    await app.sendSizeChanged({ width: 300, height: 321.2 });
    expect(frame.style.height).toBe("322px");
    await app.sendSizeChanged({ width: 300, height: 5000 });
    expect(frame.style.height).toBe("800px");
    expect(await app.requestDisplayMode({ mode: "fullscreen" })).toEqual({ mode: "inline" });

    // The theme changes under it.
    chat.element.style.setProperty("color-scheme", "light");
    await until(() => page.got.some((m) => m.method === "ui/notifications/host-context-changed"));
    expect(page.got.at(-1)!.params).toEqual({ theme: "light" });
    chat.destroy();
    expect(page.got.at(-1)!.method).toBe("ui/resource-teardown");
  });

  test("a plain object of a page tool is also the structured result, if a page may read it", async () => {
    const server = createPageToolServer();
    server.tools.set("a", chart({ name: "a" }));
    server.tools.set("b", chart({ name: "b", ui: undefined }));
    server.tools.set("c", chart({ name: "c", ui: { visibility: ["app"] } }));
    const call = async (name: string) =>
      (await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }))!.result;
    const content = [{ type: "text", text: JSON.stringify({ rows: [1, 2] }, null, 2) }];
    expect(await call("a")).toEqual({ content, structuredContent: { rows: [1, 2], month: undefined } });
    expect(await call("b")).toEqual({ content });
    expect(await call("c")).toMatchObject({ structuredContent: { rows: [1, 2] } });
  });

  test("it stands in the card of its call, whichever comes first, and survives what the chat draws", async () => {
    const { chat, mcp, report, up, root } = await chatWith({ tools: [chart()] });
    const call = (toolCallId?: string, sessionId?: string) =>
      mcp("tools/call", { name: "chart", arguments: { month: toolCallId } }, { sessionId, toolCallId });
    // Two at the same time; the calls come before their reports, and in another order.
    await Promise.all([call("t2", "s"), call("t1", "s")]);
    report("t1", "in_progress");
    report("t2", "completed");
    await until(() => frames(root).length === 2);
    const cards = () =>
      frames(root).map((frame) => [frame.closest<HTMLElement>(".tool")!.dataset.tool, frame.title, frame]);
    const before = cards();
    expect(before.map(([card]) => card)).toEqual(["t1", "t2"]);
    const months = [];
    for (const frame of frames(root)) {
      const { seen } = await pageIn(frame).connect();
      await until(() => seen.length === 2);
      months.push(seen[0]!.input);
    }
    expect(months).toEqual([{ month: "t1" }, { month: "t2" }]);
    report("t1", "completed");
    up("s", "agent_message", { messageId: "m", content: [{ type: "text", text: "Done" }] });
    up("s", "compaction_update", { compactionId: "c", status: "completed" });
    await until(() => root.querySelector(".compaction"));
    expect(cards()).toEqual(before);

    // A second request of a call that has its result is no second page.
    await call("t1", "s");
    await tick();
    expect(cards()).toEqual(before);
    chat.newSession();
    expect(frames(root)).toEqual([]);
    chat.destroy();
  });

  test("an id that an agent uses again belongs to the new call", async () => {
    const { chat, mcp, report, up, root } = await chatWith({ tools: [chart()] });
    const call = (month: string) => mcp("tools/call", { name: "chart", arguments: { month } }, ids);
    report("t1", "in_progress");
    await call("May");
    const first = await frameIn(root);
    report("t1", "completed");
    up("s", "state_update", { state: "idle", stopReason: "end_turn" });
    await call("June");
    await tick();
    expect(frames(root)).toEqual([first]);
    up("s", "state_update", { state: "running" });
    report("t1", "in_progress");
    await until(() => frames(root).length === 2);
    expect(frames(root)[0]).toBe(first);
    const { seen } = await pageIn(frames(root)[1]!).connect();
    await until(() => seen.length === 2);
    expect(seen[0]).toEqual({ input: { month: "June" } });
    chat.destroy();
  });

  test("a page that never got its card is not in a later call with the same id", async () => {
    const { chat, mcp, report, up, root } = await chatWith({ tools: [chart()] });
    report("t0", "in_progress");
    await mcp("tools/call", { name: "chart" }, ids); // never reported
    up("s", "state_update", { state: "idle", stopReason: "end_turn" });
    await tick();
    up("s", "state_update", { state: "running" });
    report("t1", "in_progress"); // another tool
    await until(() => root.querySelector("[data-tool=t1]"));
    await tick();
    expect(frames(root)).toEqual([]);
    chat.destroy();
  });

  test("a tool that is for pages only from now on is not there for the agent", async () => {
    const { chat, mcp } = await chatWith({ tools: [chart()] });
    await mcp("tools/list", {});
    chat.addTool(chart({ ui: { visibility: ["app"] } }));
    expect((await mcp("tools/call", { name: "chart" }, ids)).result.error.code).toBe(-32602);
    chat.destroy();
  });

  test("without ids there is no page, and an unknown session is refused", async () => {
    let calls = 0;
    const handler = () => `call ${++calls}`;
    const { chat, mcp, report, root } = await chatWith({ tools: [chart({ handler }), { name: "plain", handler }] });
    report("t1", "in_progress");
    for (const context of [{}, { sessionId: "s" }, { toolCallId: "t1" }, { sessionId: null, toolCallId: null }])
      expect((await mcp("tools/call", { name: "chart" }, context)).result.result.content[0].text).toBe(`call ${calls}`);
    expect(calls).toBe(4);
    expect((await mcp("tools/call", { name: "chart" }, { ...ids, sessionId: "other" })).error).toMatchObject({
      code: -32602,
    });
    expect(calls).toBe(4); // it did not run
    // Without a page nothing depends on the session.
    expect((await mcp("tools/call", { name: "plain" }, { ...ids, sessionId: "other" })).result.result).toBeDefined();
    await tick();
    expect(frames(root)).toEqual([]);
    chat.destroy();
  });

  test("in the card of the subagent that calls the tool", async () => {
    const { chat, mcp, report, up, root } = await chatWith({ tools: [chart()] });
    report("t1", "in_progress"); // the same id in the main session
    up("s", "subagent_update", { sessionId: "c1", title: "Helper", state: { state: "running" } });
    report("t1", "in_progress", "c1");
    await mcp("tools/call", { name: "chart" }, { sessionId: "c1", toolCallId: "t1" });
    const frame = await frameIn(root);
    expect(frame.closest(".subagent")).not.toBeNull();
    chat.destroy();
  });

  test("a call that is cancelled or fails says so", async () => {
    const { chat, mcp, report, root } = await chatWith({
      tools: [chart({ handler: () => new Promise(() => {}) })],
      mcpServers: {
        cad: {
          handleRequest: async ({ id, method }) => ({
            jsonrpc: "2.0",
            id: id ?? null,
            ...(method === "tools/list"
              ? { result: { tools: [{ name: "part", _meta: { ui: { resourceUri: "ui://cad/part" } } }] } }
              : method === "resources/read"
                ? {
                    result: {
                      contents: [{ uri: "ui://cad/part", mimeType: "text/html;profile=mcp-app", blob: btoa("<p>") }],
                    },
                  }
                : { error: { code: -32000, message: "No kernel" } }),
          }),
        },
      },
    });
    report("t1", "in_progress");
    void mcp("tools/call", { name: "chart" }, ids).catch(() => {});
    const { seen } = await pageIn(await frameIn(root)).connect();
    report("t1", "cancelled");
    await until(() => seen.length === 2);
    expect(seen[1]).toEqual({ cancelled: "cancelled" });

    report("t2", "in_progress");
    await mcp("tools/call", { name: "part" }, { ...ids, toolCallId: "t2" }, "cad");
    await until(() => frames(root).length === 2);
    const second = await pageIn(frames(root)[1]!).connect();
    await until(() => second.seen.length === 2);
    expect(second.seen[1]).toEqual({ cancelled: "No kernel" });
    chat.destroy();
  });

  describe("what the page asks for", () => {
    const permission = (root: ParentNode) => root.querySelector<HTMLElement>(".permission");

    test("tools of its own server: at once if read-only, else the user is asked", async () => {
      const ran: unknown[] = [];
      const tool = (name: string, more: Partial<PageTool> = {}): PageTool => ({
        name,
        handler: (args) => (ran.push([name, args]), "ok"),
        ...more,
      });
      const other = createPageToolServer("other");
      other.tools.set("elsewhere", tool("elsewhere", { annotations: { readOnlyHint: true } }));
      const { chat, root, page } = await shown({
        tools: [
          chart(),
          tool("read", { annotations: { readOnlyHint: true }, ui: { visibility: ["app"] } }),
          tool("save"),
          tool("agent_only", { annotations: { readOnlyHint: true }, ui: { visibility: ["model"] } }),
        ],
        mcpServers: { other },
      });
      const { app } = await page.connect();
      const ok = { content: [{ type: "text", text: "ok" }] };
      expect(await app.callServerTool({ name: "read", arguments: { a: 1 } })).toEqual(ok as never);
      expect(permission(root)).toBeNull();
      for (const name of ["agent_only", "elsewhere", "nothing"])
        expect(await app.callServerTool({ name }).catch((err: Error) => err.message)).toContain("can't call");
      expect(ran).toEqual([["read", { a: 1 }]]);

      // One question at a time.
      const saves = [1, 2].map((n) => app.callServerTool({ name: "save", arguments: { n } }));
      await until(() => permission(root));
      await tick();
      expect(root.querySelectorAll(".permission")).toHaveLength(1);
      expect(root.querySelector(".permission-title")!.textContent).toBe("The page of chart wants to: run save");
      expect(permission(root)!.querySelector("pre")!.textContent).toBe('{\n  "n": 1\n}');
      expect(ran).toHaveLength(1);
      permission(root)!.querySelector<HTMLButtonElement>("button.allow")!.click();
      expect(await saves[0]).toEqual(ok as never);
      await until(() => permission(root));
      permission(root)!.querySelector<HTMLButtonElement>("button.reject")!.click();
      expect(await saves[1]).toMatchObject({ isError: true });
      expect(ran.slice(1)).toEqual([["save", { n: 1 }]]);

      // The tool gets what the question shows, and no more.
      const hidden = Object.assign([], { n: 3 });
      expect((await page.ask("tools/call", { name: "save", arguments: hidden })).error.code).toBe(-32602);
      const within = page.ask("tools/call", { name: "save", arguments: { list: new Map([["n", 3]]) } });
      await until(() => permission(root));
      expect(permission(root)!.querySelector("pre")!.textContent).toBe('{\n  "list": {}\n}');
      permission(root)!.querySelector<HTMLButtonElement>("button.allow")!.click();
      await within;
      expect(ran.pop()).toEqual(["save", { list: {} }]);

      // The question goes with its page.
      void page.say({ id: "late", method: "tools/call", params: { name: "save" } });
      await until(() => permission(root));
      chat.newSession();
      await tick();
      expect([permission(root), ran.length]).toEqual([null, 2]);
      chat.destroy();
    });

    test("messages from other windows, and what is not a message, count for nothing", async () => {
      const { chat, frame, page } = await shown();
      const init = { id: 1, method: "ui/initialize", params: {} };
      for (const source of [null, window]) page.say(init, source);
      window.dispatchEvent(new MessageEvent("message", { data: init, source: frame.contentWindow as Window }));
      window.dispatchEvent(new MessageEvent("message", { data: null, source: frame.contentWindow as Window }));
      await tick();
      expect(page.got).toEqual([]);
      page.say(init);
      await until(() => page.got.length === 1);
      expect(page.got[0]!.result.protocolVersion).toBe("2026-01-26");
      expect((await page.ask("sampling/createMessage")).error.code).toBe(-32601);
      expect((await page.ask("ping")).result).toEqual({});
      chat.destroy();
    });

    test("links open in a new tab, web links after a click only", async () => {
      const open = spyOn(window, "open").mockReturnValue(null);
      const activation = { isActive: true };
      Object.defineProperty(navigator, "userActivation", { value: activation, configurable: true });
      const { chat, page } = await shown();
      let clicks = 0;
      const link = async (url: unknown, clicked = true) => {
        const id = `link-${++clicks}`;
        page.say({ id, method: "ui/open-link", params: { url }, clicked });
        await until(() => page.got.some((m) => m.id === id));
        return page.got.find((m) => m.id === id)!;
      };
      expect((await link("https://example.com/a?b")).result).toEqual({});
      expect(open.mock.calls).toEqual([["https://example.com/a?b", "_blank", "noopener,noreferrer"]]);
      for (const url of ["javascript:alert(1)", "data:text/html,x", "/relative", "file:///etc/passwd", 7])
        expect((await link(url)).error).toBeDefined();
      // A click in the chat, not in the page.
      expect((await link("https://example.com/", false)).error).toBeDefined();
      activation.isActive = false;
      expect((await link("https://example.com/")).error).toBeDefined();
      expect(open).toHaveBeenCalledTimes(1);
      open.mockRestore();
      Reflect.deleteProperty(navigator, "userActivation");
      chat.destroy();
    });

    test("a message goes into the input behind what is there, and is not sent", async () => {
      const { chat, root, received, page } = await shown();
      const { app } = await page.connect();
      const input = root.querySelector("textarea")!;
      input.value = "My draft";
      const text = (t: string) => ({ type: "text" as const, text: t });
      expect(await app.sendMessage({ role: "user", content: [text("Explain May"), text("please")] })).toEqual({});
      expect(input.value).toBe("My draft\n\nExplain May\n\nplease");
      expect((await page.ask("ui/message", { role: "assistant", content: [text("x")] })).error).toBeDefined();
      expect((await page.ask("ui/message", { role: "user", content: [{ type: "image" }] })).error).toBeDefined();
      await tick();
      expect(received.filter((m) => m.method === "session/prompt")).toHaveLength(1);
      chat.destroy();
    });
  });

  describe("a page that can't be shown leaves the normal card", () => {
    const card = (chat: AcpChat) => chat.shadowRoot.querySelector(".tool")!;

    test("when the server doesn't give one, or something else", async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const failing = () => {
        throw new Error("no page today");
      };
      const { chat, mcp, report } = await chatWith({ tools: [chart({ ui: { html: failing } })] });
      report("t1", "in_progress");
      expect((await mcp("tools/call", { name: "chart" }, ids)).result.result.content).toHaveLength(1);
      await until(() => warn.mock.calls.length > 0);
      expect(warn.mock.calls[0]![0]).toContain("no page today");
      expect(card(chat).querySelector("iframe")).toBeNull();
      expect(card(chat).querySelector(".tool-name")!.textContent).toBe("t1");
      chat.destroy();
      warn.mockRestore();
    });

    test("when the site's CSP stops the frame's script", async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const { chat, frame } = await shown();
      frame.dispatchEvent(new Event("load"));
      await until(() => !frame.isConnected);
      expect(warn.mock.calls[0]![0]).toContain("Content-Security-Policy");
      chat.destroy();
      warn.mockRestore();
    });
  });

  test("the frame's document: the CSP before the page, declared web addresses only, the page quoted", async () => {
    const html = `</iframe><script>"&amp;"</script>`;
    const connectDomains = ["https://api.example.com", "wss://live.example.com", "x; script-src *", "'self'", "*"];
    const resourceDomains = ["https://*.example.com", "https://a.example https://b.example", "data:"];
    const { chat, frame, page } = await shown({
      tools: [chart({ ui: { html: async () => html, csp: { connectDomains, resourceDomains } } })],
    });
    const text = frame.getAttribute("srcdoc")!;
    expect(text.indexOf("Content-Security-Policy")).toBeLessThan(text.indexOf("<iframe"));
    expect(text).toContain(`srcdoc="</iframe><script>&quot;&amp;amp;&quot;</script>"`);
    const policy = /Content-Security-Policy" content="([^"]*)"/.exec(text)![1]!.split("; ");
    expect(policy).toContain("connect-src data: blob: https://api.example.com wss://live.example.com");
    expect(policy).toContain("img-src data: blob: https://*.example.com");
    expect(policy).toContain("frame-src 'none'");
    expect(policy).toContain("form-action 'none'");
    expect(policy.join()).not.toContain("self");
    const { sandbox } = (await page.ask("ui/initialize")).result.hostCapabilities;
    expect(sandbox.csp.resourceDomains).toEqual(["https://*.example.com"]);
    chat.destroy();
  });

  test("with the BYOK agent", async () => {
    const call = { id: "c", type: "function", function: { name: "chart", arguments: '{"month":"May"}' } };
    let turns = 0;
    const el = document.createElement("div");
    document.body.append(el);
    const chat = mountAcpChat(el, {
      storage: null,
      defaultSettings: { apiKey: "k" },
      tools: [chart()],
      fetch: async (url) => {
        if (!String(url).endsWith("/chat/completions")) return Response.json({ data: [] });
        const message = turns++ ? { content: "Done" } : { content: null, tool_calls: [call] };
        return Response.json({ choices: [{ message, finish_reason: turns > 1 ? "stop" : "tool_calls" }] });
      },
    });
    await chat.send("Show May");
    const { seen } = await pageIn(await frameIn(chat.shadowRoot)).connect();
    await until(() => seen.length === 2);
    expect(seen[0]).toEqual({ input: { month: "May" } });
    expect(seen[1]).toMatchObject({ result: { structuredContent: { rows: [1, 2], month: "May" } } });
    chat.destroy();
  });

  test("the BYOK agent's calls name their session and tool call", async () => {
    const seen: unknown[] = [];
    const [tool] = await toolsFromMcpHandler({
      handleRequest: async (req, context) => {
        if (req.method === "tools/call") seen.push(context);
        return { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "a" }], content: [] } };
      },
    });
    await tool!.execute({}, { ...ids, signal: new AbortController().signal });
    expect(seen).toEqual([ids]);
  });
});
