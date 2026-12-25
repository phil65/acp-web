import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  AcpClient,
  AcpError,
  AcpSessionStore,
  approveAllPermissions,
  createHttpSseTransport,
  type FetchLike,
  type JsonRpcMessage,
  type SessionUpdateNotification,
} from "../src/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests read arbitrary params
type Rpc = Record<string, unknown> & { id?: number | string; method?: string; params?: any };

/** A stream's messages, kept until a receiver attaches (as the official SDK's server does). */
class Mailbox {
  queue: Rpc[] = [];
  res?: ServerResponse;
  push(msg: Rpc) {
    if (this.res) this.res.write(`data: ${JSON.stringify(msg)}\n\n`);
    else this.queue.push(msg);
  }
  attach(res: ServerResponse) {
    this.res = res;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(": open\n\n");
    for (const msg of this.queue.splice(0)) this.push(msg);
    res.on("close", () => {
      if (this.res === res) this.res = undefined;
    });
  }
}

interface Log {
  posts: { method?: string; id?: unknown; connection?: string; session?: string; body: Rpc }[];
  gets: { connection?: string; session?: string }[];
  deletes: string[];
  errors: string[];
}

/**
 * A Streamable HTTP ACP server after ACP's transport RFD: `initialize` answered in its POST with
 * `Acp-Connection-Id`, everything else 202 with the answers on the connection's or a session's
 * `GET` stream, `DELETE` ends the connection.
 */
async function startStreamableServer(opts: { strictSessions?: boolean; endClosedStreams?: boolean } = {}) {
  const log: Log = { posts: [], gets: [], deletes: [], errors: [] };
  let connections = 0;
  let sessions = 0;
  let agentRequests = 900;
  const connection = { id: "", main: new Mailbox(), sessions: new Map<string, Mailbox>() };
  const waiting = new Map<unknown, { session: string; resolve: (msg: Rpc) => void }>();
  const sessionBox = (sid: string) => {
    let box = connection.sessions.get(sid);
    if (!box) connection.sessions.set(sid, (box = new Mailbox()));
    return box;
  };
  const created = new Set<string>();
  /** `paramsSession`: what the request's params name (`null`: no `sessionId`). */
  const askClient = (sid: string, method: string, params: Rpc, paramsSession: string | null = sid) =>
    new Promise<Rpc>((resolve) => {
      const id = ++agentRequests;
      waiting.set(id, { session: sid, resolve });
      sessionBox(sid).push({
        jsonrpc: "2.0",
        id,
        method,
        params: { ...(paramsSession ? { sessionId: paramsSession } : {}), ...params },
      });
    });
  const update = (sid: string, upd: Rpc) =>
    sessionBox(sid).push({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: upd },
    });

  async function handleMessage(msg: Rpc, sessionHeader: string | undefined) {
    if (msg.method === undefined) {
      const entry = waiting.get(msg.id);
      if (!entry) return log.errors.push(`unknown response ${String(msg.id)}`);
      if (sessionHeader !== entry.session) {
        log.errors.push(`response ${String(msg.id)} with session ${String(sessionHeader)}`);
      }
      waiting.delete(msg.id);
      entry.resolve(msg);
      return;
    }
    const reply = (box: Mailbox, result: unknown) => box.push({ jsonrpc: "2.0", id: msg.id, result });
    switch (msg.method) {
      case "session/new": {
        const sid = `sess_${++sessions}`;
        created.add(sid);
        // Before the session is known to the client: buffered for its stream.
        update(sid, { sessionUpdate: "session_info_update", title: `Session ${sid}` });
        reply(connection.main, { sessionId: sid, configOptions: [] });
        return;
      }
      case "session/list":
        reply(connection.main, { sessions: [] });
        return;
      case "session/resume":
        reply(sessionBox(msg.params.sessionId), { configOptions: [] });
        return;
      case "session/close": {
        const box = sessionBox(msg.params.sessionId);
        reply(box, {});
        if (opts.endClosedStreams) box.res?.end();
        return;
      }
      case "session/prompt": {
        const sid = msg.params.sessionId as string;
        const word = (msg.params.prompt[0] as { text: string }).text;
        reply(sessionBox(sid), { messageId: `msg_${String(msg.id)}` });
        update(sid, { sessionUpdate: "state_update", state: "running" });
        for (const piece of ["1", "2", "3", "4"]) {
          update(sid, {
            sessionUpdate: "agent_message_chunk",
            messageId: `a_${String(msg.id)}`,
            content: { type: "text", text: `${word}${piece} ` },
          });
        }
        if (word === "ask") {
          const answer = await askClient(sid, "session/request_permission", {
            title: "Write file",
            options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }],
          });
          const outcome = (answer.result as { outcome: { optionId?: string } }).outcome;
          update(sid, {
            sessionUpdate: "agent_message_chunk",
            messageId: `a_${String(msg.id)}`,
            content: { type: "text", text: `answer:${outcome.optionId}` },
          });
        }
        if (word === "askbare" || word === "askforged") {
          // An elicitation whose params name no session, or another one: the answer must
          // still carry the session of the stream that asked.
          const answer = await askClient(
            sid,
            "elicitation/create",
            { mode: "form", message: "Name?", requestedSchema: { type: "object", properties: {} } },
            word === "askbare" ? null : "sess_other",
          );
          update(sid, {
            sessionUpdate: "agent_message_chunk",
            messageId: `a_${String(msg.id)}`,
            content: { type: "text", text: `answer:${(answer.result as { action: string }).action}` },
          });
        }
        if (word === "hang") return; // the turn never ends
        update(sid, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
        return;
      }
      default:
        reply(connection.main, {});
    }
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const conn = req.headers["acp-connection-id"] as string | undefined;
    const session = req.headers["acp-session-id"] as string | undefined;
    const text = (status: number, body: string) => {
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(body);
    };
    if (req.headers.authorization !== "Bearer test-key") return text(401, "Unauthorized");

    if (req.method === "DELETE") {
      log.deletes.push(conn ?? "");
      if (conn !== connection.id) return text(404, "Unknown Acp-Connection-Id");
      connection.main.res?.end();
      for (const box of connection.sessions.values()) box.res?.end();
      res.writeHead(202);
      res.end();
      return;
    }

    if (req.method === "GET") {
      log.gets.push({ connection: conn, session });
      if (!String(req.headers.accept).includes("text/event-stream")) return text(406, "Not Acceptable");
      if (conn !== connection.id) return text(404, "Unknown Acp-Connection-Id");
      if (session && opts.strictSessions && !created.has(session)) {
        return text(404, "Unknown Acp-Session-Id");
      }
      const box = session ? sessionBox(session) : connection.main;
      if (box.res) return text(409, "Outbound stream already has an active receiver");
      box.attach(res);
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Rpc;
    log.posts.push({ method: msg.method, id: msg.id, connection: conn, session, body: msg });

    if (msg.method === "initialize") {
      if (conn) return text(400, "Initialize not allowed on existing connection");
      connection.id = `conn_${++connections}`;
      res.writeHead(200, { "content-type": "application/json", "acp-connection-id": connection.id });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: "streamable-test", version: "1.0.0" },
            capabilities: { session: { resume: {} } },
          },
        }),
      );
      return;
    }
    if (!conn) return text(400, "Missing Acp-Connection-Id");
    if (conn !== connection.id) return text(404, "Unknown Acp-Connection-Id");
    const paramsSession = (msg.params as { sessionId?: string } | undefined)?.sessionId;
    if (paramsSession && session !== paramsSession) return text(400, "Missing Acp-Session-Id");
    res.writeHead(202);
    res.end();
    void handleMessage(msg, session);
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/api/acp`,
    log,
    connection,
    /** Ends a stream from the server's side, as a proxy dropping it would. */
    drop(sessionId?: string, how: "end" | "reset" = "end") {
      const box = sessionId ? connection.sessions.get(sessionId) : connection.main;
      if (how === "end") box?.res?.end();
      else box?.res?.destroy();
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

const servers: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

async function setup(opts: Parameters<typeof startStreamableServer>[0] = {}) {
  const server = await startStreamableServer(opts);
  servers.push(server);
  const transport = createHttpSseTransport(server.url, {
    headers: { Authorization: "Bearer test-key" },
  });
  const client = new AcpClient(transport, {
    onPermissionRequest: approveAllPermissions,
    onElicitationRequest: () => ({ action: "decline" }),
  });
  return { server, transport, client };
}

const textOf = (n: SessionUpdateNotification) => {
  const u = n.update as { sessionUpdate: string; content?: { text?: string } };
  return u.sessionUpdate === "agent_message_chunk" ? (u.content?.text ?? "") : "";
};

describe("createHttpSseTransport over Streamable HTTP", () => {
  test("initialize, two sessions on one connection, notifications in order", async () => {
    const { server, transport, client } = await setup();
    try {
      const init = await client.initialize();
      expect(init.info.name).toBe("streamable-test");
      expect(transport.connectionId).toBe("conn_1");

      const titles: string[] = [];
      const chunks = new Map<string, string[]>();
      client.onUpdate((n) => {
        const u = n.update as { sessionUpdate: string; title?: string };
        if (u.sessionUpdate === "session_info_update") titles.push(String(u.title));
        const t = textOf(n);
        if (t) chunks.set(n.sessionId, [...(chunks.get(n.sessionId) ?? []), t]);
      });

      const a = await client.newSession({ cwd: "/" });
      const b = await client.newSession({ cwd: "/" });
      expect([a.sessionId, b.sessionId]).toEqual(["sess_1", "sess_2"]);
      expect((await client.listSessions()).sessions).toEqual([]);

      const [ta, tb] = await Promise.all([client.prompt(a.sessionId, "a"), client.prompt(b.sessionId, "b")]);
      expect(ta.text).toBe("a1 a2 a3 a4 ");
      expect(tb.text).toBe("b1 b2 b3 b4 ");
      expect(chunks.get("sess_1")).toEqual(["a1 ", "a2 ", "a3 ", "a4 "]);
      expect(chunks.get("sess_2")).toEqual(["b1 ", "b2 ", "b3 ", "b4 "]);
      // Sent before the client knew the session: kept for its stream, not lost.
      expect(titles.sort()).toEqual(["Session sess_1", "Session sess_2"]);

      // An agent request on a session stream is answered with that session's header.
      const asked = await client.prompt(a.sessionId, "ask");
      expect(asked.text).toContain("answer:ok");
      expect(server.log.errors).toEqual([]);

      const later = server.log.posts.filter((p) => p.method !== "initialize");
      expect(later.every((p) => p.connection === "conn_1")).toBe(true);
      expect(server.log.posts.find((p) => p.method === "initialize")?.connection).toBeUndefined();
      expect(server.log.gets.map((g) => g.session ?? "connection").sort()).toEqual(["connection", "sess_1", "sess_2"]);
      // The client answers the agent's request on the session (the 2nd prompt of sess_1)
      const response = server.log.posts.find((p) => p.method === undefined);
      expect(response?.session).toBe("sess_1");
    } finally {
      client.dispose();
      await transport.closed;
    }
    expect(server.log.deletes).toEqual(["conn_1"]);
  });

  test("a resumed session gets its stream before the resume is posted", async () => {
    const { server, transport, client } = await setup();
    try {
      await client.initialize();
      await client.resumeSession({ sessionId: "sess_old", cwd: "/" });
      const getIndex = server.log.gets.findIndex((g) => g.session === "sess_old");
      expect(getIndex).toBeGreaterThan(-1);
      const resume = server.log.posts.find((p) => p.method === "session/resume");
      expect(resume?.session).toBe("sess_old");
      const turn = await client.prompt("sess_old", "r");
      expect(turn.text).toBe("r1 r2 r3 r4 ");
      expect(server.log.gets.filter((g) => g.session === "sess_old")).toHaveLength(1);
    } finally {
      client.dispose();
      await transport.closed;
    }
  });

  test("a dropped session stream closes the transport with the reason", async () => {
    const { server, transport, client } = await setup();
    const reasons: unknown[] = [];
    transport.onClose?.((reason) => reasons.push(reason));
    try {
      await client.initialize();
      const { sessionId } = await client.newSession({ cwd: "/" });
      const turn = client.prompt(sessionId, "hang");
      // Wait for the turn to be running, then cut its stream.
      await new Promise<void>((resolve) => {
        const off = client.onUpdate((n) => {
          if (textOf(n) === "hang4 ") {
            off();
            resolve();
          }
        });
      });
      server.drop(sessionId);
      const err = await turn.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AcpError);
      expect((err as AcpError).message).toContain(`session stream (${sessionId})`);
      expect(reasons).toEqual([`ACP session stream (${sessionId}) ended`]);
      await transport.closed;
      // The server is told to end the connection (and the hanging turn).
      expect(server.log.deletes).toEqual(["conn_1"]);
      await expect(client.listSessions()).rejects.toThrow();
    } finally {
      client.dispose();
    }
  });

  test("a dropped connection stream closes the transport", async () => {
    const { server, transport, client } = await setup();
    try {
      await client.initialize();
      const pending = client.newSession({ cwd: "/" });
      server.drop(undefined, "reset");
      // Either the drop or the answer comes first; once dropped, nothing is pending.
      await pending.catch(() => {});
      await transport.closed;
      await expect(client.newSession({ cwd: "/" })).rejects.toThrow(/closed/);
      expect(server.log.deletes).toEqual(["conn_1"]);
    } finally {
      client.dispose();
    }
  });

  test("close() aborts the streams and sends DELETE", async () => {
    const { server, transport, client } = await setup();
    await client.initialize();
    await client.newSession({ cwd: "/" });
    transport.close();
    await transport.closed;
    expect(server.log.deletes).toEqual(["conn_1"]);
    // The server sees the end of its streams on their own connections, maybe after the DELETE.
    const { main, sessions } = server.connection;
    const open = () => [main, ...sessions.values()].some((box) => box.res);
    for (let i = 0; i < 200 && open(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(open()).toBe(false);
    await expect(transport.send({ jsonrpc: "2.0", method: "x" })).rejects.toThrow(/closed/);
    client.dispose();
  });

  test("a rejected key fails initialize without deciding the way", async () => {
    const server = await startStreamableServer();
    servers.push(server);
    let key = "wrong";
    const transport = createHttpSseTransport(server.url, {
      getHeaders: () => ({ Authorization: `Bearer ${key}` }),
    });
    const client = new AcpClient(transport);
    try {
      await expect(client.initialize()).rejects.toThrow(/HTTP 401/);
      key = "test-key";
      await client.initialize();
      expect(transport.connectionId).toBe("conn_1");
      const { sessionId } = await client.newSession({ cwd: "/" });
      expect(sessionId).toBe("sess_1");
    } finally {
      client.dispose();
      await transport.closed;
    }
  });
});

describe("Streamable HTTP: one session's trouble stays in that session", () => {
  test("closing one session drops its stream; the other's turn goes on", async () => {
    for (const endClosedStreams of [false, true]) {
      const { server, transport, client } = await setup({ endClosedStreams });
      try {
        await client.initialize();
        const a = await client.newSession({ cwd: "/" });
        const b = await client.newSession({ cwd: "/" });
        await client.prompt(a.sessionId, "a");
        await client.closeSession(a.sessionId);
        await new Promise((r) => setTimeout(r, 20));
        // The transport stopped reading the closed session's stream.
        expect(server.connection.sessions.get(a.sessionId)?.res).toBeUndefined();
        expect((await client.prompt(b.sessionId, "b")).text).toBe("b1 b2 b3 b4 ");
        expect(server.log.deletes).toEqual([]);
      } finally {
        client.dispose();
        await transport.closed;
      }
    }
  });

  test("an idle session's stream that ends is opened again by its next message", async () => {
    const { server, transport, client } = await setup();
    const reasons: unknown[] = [];
    transport.onClose?.((reason) => reasons.push(reason));
    try {
      await client.initialize();
      const { sessionId } = await client.newSession({ cwd: "/" });
      await client.prompt(sessionId, "x");
      server.drop(sessionId);
      await new Promise((r) => setTimeout(r, 20));
      expect(reasons).toEqual([]);
      expect((await client.prompt(sessionId, "y")).text).toBe("y1 y2 y3 y4 ");
      expect(server.log.gets.filter((g) => g.session === sessionId)).toHaveLength(2);
    } finally {
      client.dispose();
      await transport.closed;
    }
  });

  test("a refused stream (404) fails that session's request, not the connection", async () => {
    const { transport, client } = await setup({ strictSessions: true });
    try {
      await client.initialize();
      const { sessionId } = await client.newSession({ cwd: "/" });
      const turn = client.prompt(sessionId, "hang");
      await expect(client.resumeSession({ sessionId: "sess_unknown", cwd: "/" })).rejects.toThrow(
        /session stream \(sess_unknown\) refused: HTTP 404/,
      );
      // The other session and the connection are untouched.
      expect((await client.listSessions()).sessions).toEqual([]);
      client.dispose();
      await turn.catch(() => {});
    } finally {
      client.dispose();
      await transport.closed;
    }
  });
});

describe("Streamable HTTP: session headers", () => {
  test("an agent request is answered on the session of the stream that brought it", async () => {
    const { server, transport, client } = await setup();
    try {
      await client.initialize();
      const { sessionId } = await client.newSession({ cwd: "/" });
      expect((await client.prompt(sessionId, "askbare")).text).toContain("answer:decline");
      expect((await client.prompt(sessionId, "askforged")).text).toContain("answer:decline");
      expect(server.log.errors).toEqual([]);
      // The forged session got no stream.
      expect(server.log.gets.some((g) => g.session === "sess_other")).toBe(false);
    } finally {
      client.dispose();
      await transport.closed;
    }
  });

  test("$/cancel_request carries the session of the request it cancels", async () => {
    const { server, transport, client } = await setup();
    try {
      await client.initialize();
      const { sessionId } = await client.newSession({ cwd: "/" });
      const prompt = transport.send({
        jsonrpc: "2.0",
        id: 777,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "hang" }] },
      });
      const cancel = transport.send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 777 } });
      await Promise.all([prompt, cancel]);
      const post = server.log.posts.find((p) => p.method === "$/cancel_request");
      expect(post?.session).toBe(sessionId);
    } finally {
      client.dispose();
      await transport.closed;
    }
  });
});

// --- A scripted fetch, to stop the transport at each await ---------------------------------

interface Call {
  method: string;
  headers: Headers;
  body?: Rpc;
  signal?: AbortSignal;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const abortError = () => new DOMException("aborted", "AbortError");

/** A body that sends `chunks`, then stays open until `end()`, erroring when `signal` aborts. */
function body(signal: AbortSignal | undefined, chunks: string[] = []) {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      for (const chunk of chunks) c.enqueue(encoder.encode(chunk));
      signal?.addEventListener("abort", () => {
        try {
          c.error(abortError());
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return {
    stream,
    state,
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    end: () => controller.close(),
  };
}

/** Answers held until the test settles them; an aborted call rejects like `fetch` does. */
function scriptedFetch() {
  const calls: Call[] = [];
  const held: { call: Call; answer: ReturnType<typeof deferred<Response>> }[] = [];
  const fetchFn: FetchLike = (_input, init) => {
    const call: Call = {
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers as HeadersInit),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as Rpc) : undefined,
      signal: init?.signal ?? undefined,
    };
    calls.push(call);
    if (call.signal?.aborted) return Promise.reject(abortError());
    const answer = deferred<Response>();
    call.signal?.addEventListener("abort", () => answer.reject(abortError()));
    held.push({ call, answer });
    return answer.promise;
  };
  /** The next held call matching `match`. */
  const next = async (match: (c: Call) => boolean) => {
    for (let i = 0; i < 200; i++) {
      const index = held.findIndex((h) => match(h.call));
      if (index >= 0) return held.splice(index, 1)[0]!;
      await new Promise((r) => setTimeout(r, 1));
    }
    throw new Error("no such call");
  };
  return { fetchFn, calls, next };
}

const isPost = (method: string) => (c: Call) => c.method === "POST" && c.body?.method === method;
const isGet = (session?: string) => (c: Call) =>
  c.method === "GET" && (c.headers.get("acp-session-id") ?? undefined) === session;
const initAnswer = (id: unknown, connection = "conn_x") =>
  new Response(
    JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 2, info: { name: "s", version: "1" } } }),
    { headers: { "content-type": "application/json", "acp-connection-id": connection } },
  );
const settle = () => new Promise((r) => setTimeout(r, 5));
const until = async (done: () => boolean) => {
  while (!done()) await settle();
};
const initialize = { jsonrpc: "2.0" as const, id: 1, method: "initialize", params: {} };

describe("Streamable HTTP: close() at each await", () => {
  test("while initialize is posted: a connection id that still arrives is deleted", async () => {
    const f = scriptedFetch();
    const transport = createHttpSseTransport("http://x/acp", { fetch: f.fetchFn });
    const sent = transport.send(initialize);
    const post = await f.next(isPost("initialize"));
    // The answer's headers are in, the transport has not seen them yet.
    post.answer.resolve(
      new Response("{}", { headers: { "acp-connection-id": "conn_late", "content-type": "application/json" } }),
    );
    transport.close();
    await expect(sent).rejects.toThrow();
    const del = await f.next((c) => c.method === "DELETE");
    expect(del.call.headers.get("acp-connection-id")).toBe("conn_late");
    del.answer.resolve(new Response(null, { status: 202 }));
    await transport.closed;
    expect(f.calls.filter((c) => c.method === "GET")).toHaveLength(0);
  });

  test("while the answer to initialize is read: no stream opens, DELETE goes out", async () => {
    const f = scriptedFetch();
    const transport = createHttpSseTransport("http://x/acp", { fetch: f.fetchFn });
    const sent = transport.send(initialize);
    const post = await f.next(isPost("initialize"));
    const answer = body(post.call.signal, ['{"jsonrpc":"2.0",']);
    post.answer.resolve(
      new Response(answer.stream, { headers: { "acp-connection-id": "conn_1", "content-type": "application/json" } }),
    );
    await settle();
    transport.close();
    await expect(sent).rejects.toThrow();
    const del = await f.next((c) => c.method === "DELETE");
    del.answer.resolve(new Response(null, { status: 202 }));
    await transport.closed;
    expect(f.calls.filter((c) => c.method === "GET")).toHaveLength(0);
  });

  test("while the connection stream opens: it is aborted, DELETE goes out", async () => {
    const f = scriptedFetch();
    const transport = createHttpSseTransport("http://x/acp", { fetch: f.fetchFn });
    const sent = transport.send(initialize);
    const post = await f.next(isPost("initialize"));
    post.answer.resolve(initAnswer(1));
    const get = await f.next(isGet());
    transport.close();
    expect(get.call.signal?.aborted).toBe(true);
    await expect(sent).rejects.toThrow();
    (await f.next((c) => c.method === "DELETE")).answer.resolve(new Response(null, { status: 202 }));
    await transport.closed;
  });

  test("while a POST is in flight: the queued ones are never sent", async () => {
    const f = scriptedFetch();
    const transport = createHttpSseTransport("http://x/acp", { fetch: f.fetchFn });
    const sent = transport.send(initialize);
    (await f.next(isPost("initialize"))).answer.resolve(initAnswer(1));
    const get = await f.next(isGet());
    get.answer.resolve(
      new Response(body(get.call.signal).stream, { headers: { "content-type": "text/event-stream" } }),
    );
    await sent;
    const first = transport.send({ jsonrpc: "2.0", id: 2, method: "session/list", params: {} });
    const second = transport.send({ jsonrpc: "2.0", id: 3, method: "session/list", params: {} });
    const outcomes = Promise.allSettled([first, second]);
    const post = await f.next(isPost("session/list"));
    transport.close();
    expect(post.call.signal?.aborted).toBe(true);
    const [a, b] = await outcomes;
    expect(a.status).toBe("rejected");
    expect(b.status === "rejected" && String(b.reason)).toMatch(/closed/);
    expect(f.calls.filter((c) => c.method === "POST" && c.body?.id === 3)).toHaveLength(0);
    (await f.next((c) => c.method === "DELETE")).answer.resolve(new Response(null, { status: 202 }));
    await transport.closed;
  });

  test("while headers are being resolved: nothing is fetched afterwards", async () => {
    const f = scriptedFetch();
    let gate: ReturnType<typeof deferred<Record<string, string>>> | undefined;
    const transport = createHttpSseTransport("http://x/acp", {
      fetch: f.fetchFn,
      getHeaders: () => (gate ? gate.promise : {}),
    });
    const sent = transport.send(initialize);
    (await f.next(isPost("initialize"))).answer.resolve(initAnswer(1));
    const get = await f.next(isGet());
    get.answer.resolve(
      new Response(body(get.call.signal).stream, { headers: { "content-type": "text/event-stream" } }),
    );
    await sent;
    gate = deferred();
    const list = transport.send({ jsonrpc: "2.0", id: 2, method: "session/list", params: {} });
    await settle();
    transport.close();
    gate.resolve({});
    gate = undefined;
    await expect(list).rejects.toThrow(/closed/);
    (await f.next((c) => c.method === "DELETE")).answer.resolve(new Response(null, { status: 202 }));
    await transport.closed;
    expect(f.calls.filter((c) => c.body?.method === "session/list")).toHaveLength(0);
  });

  test("a refused stream whose error body never ends is aborted by close()", async () => {
    const f = scriptedFetch();
    const transport = createHttpSseTransport("http://x/acp", { fetch: f.fetchFn });
    const sent = transport.send(initialize);
    (await f.next(isPost("initialize"))).answer.resolve(initAnswer(1));
    const get = await f.next(isGet());
    get.answer.resolve(new Response(body(get.call.signal, ["Internal"]).stream, { status: 500 }));
    await settle();
    transport.close();
    expect(get.call.signal?.aborted).toBe(true);
    await expect(sent).rejects.toThrow();
    (await f.next((c) => c.method === "DELETE")).answer.resolve(new Response(null, { status: 202 }));
    await transport.closed;
  });
});

describe("Streamable HTTP: waiting", () => {
  test("nothing else is posted before the connection stream is open", async () => {
    const f = scriptedFetch();
    const transport = createHttpSseTransport("http://x/acp", { fetch: f.fetchFn });
    const sent = transport.send(initialize);
    (await f.next(isPost("initialize"))).answer.resolve(initAnswer(1));
    const get = await f.next(isGet());
    const list = transport.send({ jsonrpc: "2.0", id: 2, method: "session/list", params: {} });
    await settle();
    expect(f.calls.some((c) => c.body?.method === "session/list")).toBe(false);
    get.answer.resolve(
      new Response(body(get.call.signal).stream, { headers: { "content-type": "text/event-stream" } }),
    );
    await sent;
    (await f.next(isPost("session/list"))).answer.resolve(new Response(null, { status: 202 }));
    await list;
    transport.close();
  });

  test("a session's POST does not wait for its stream to open", async () => {
    const f = scriptedFetch();
    const transport = createHttpSseTransport("http://x/acp", { fetch: f.fetchFn });
    const sent = transport.send(initialize);
    (await f.next(isPost("initialize"))).answer.resolve(initAnswer(1));
    const get = await f.next(isGet());
    get.answer.resolve(
      new Response(body(get.call.signal).stream, { headers: { "content-type": "text/event-stream" } }),
    );
    await sent;
    const resume = transport.send({
      jsonrpc: "2.0",
      id: 2,
      method: "session/resume",
      params: { sessionId: "s1", cwd: "/" },
    });
    // The session's GET is asked first, but held: the POST goes out anyway.
    const sessionGet = await f.next(isGet("s1"));
    const post = await f.next(isPost("session/resume"));
    expect(post.call.headers.get("acp-session-id")).toBe("s1");
    post.answer.resolve(new Response(null, { status: 202 }));
    await resume;
    expect(sessionGet.call.signal?.aborted).toBe(false);
    transport.close();
    expect(sessionGet.call.signal?.aborted).toBe(true);
  });
});

describe("readSseStream: CR-only events and long lines", () => {
  test("an event ended by CR CR is delivered without waiting for more bytes", async () => {
    const f = scriptedFetch();
    const transport = createHttpSseTransport("http://x/acp", { fetch: f.fetchFn });
    const received: JsonRpcMessage[] = [];
    transport.onMessage((m) => received.push(m));
    const sent = transport.send(initialize);
    (await f.next(isPost("initialize"))).answer.resolve(initAnswer(1));
    const get = await f.next(isGet());
    const stream = body(get.call.signal, ['data: {"jsonrpc":"2.0","method":"a"}\r\r']);
    get.answer.resolve(new Response(stream.stream, { headers: { "content-type": "text/event-stream" } }));
    await sent;
    await settle();
    expect(received.map((m) => (m as { method?: string }).method)).toEqual([undefined, "a"]);
    // A LF after the CR, in the next chunk, is not a second (empty) line.
    stream.push('\ndata: {"jsonrpc":"2.0",\r\ndata: "method":"b"}\n\n');
    await settle();
    expect(received.map((m) => (m as { method?: string }).method)).toEqual([undefined, "a", "b"]);
    transport.close();
  });

  test("a long data line in many small chunks arrives whole", async () => {
    const text = "x".repeat(2_000_000);
    const event = `data: ${JSON.stringify({ jsonrpc: "2.0", method: "big", params: { text } })}\n\n`;
    const chunks: string[] = [];
    for (let i = 0; i < event.length; i += 4096) chunks.push(event.slice(i, i + 4096));
    const fetchFn: FetchLike = async () =>
      new Response(body(undefined, chunks).stream, { headers: { "content-type": "text/event-stream" } });
    const transport = createHttpSseTransport("http://x/acp", { fetch: fetchFn });
    const received: JsonRpcMessage[] = [];
    transport.onMessage((m) => received.push(m));
    const started = performance.now();
    await transport.send(initialize);
    while (received.length === 0 && performance.now() - started < 5000) await settle();
    expect((received[0] as { params: { text: string } }).params.text.length).toBe(text.length);
    expect(performance.now() - started).toBeLessThan(2000);
    transport.close();
  });
});

describe("createHttpSseTransport with replies in the POST's response", () => {
  test("keeps the session header and streams a prompt's events from its response", async () => {
    const seen: { method?: string; session?: string }[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Rpc;
      seen.push({ method: msg.method, session: req.headers["acp-session-id"] as string });
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "legacy_1" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: 2, info: { name: "legacy", version: "1" }, capabilities: {} },
          }),
        );
        return;
      }
      if (msg.method === "session/new") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const events: Rpc[] = [
        { jsonrpc: "2.0", id: msg.id, result: { messageId: "m" } },
        ...["one ", "two"].map((text) => ({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "s1",
            update: { sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text } },
          },
        })),
        {
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s1", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } },
        },
      ];
      // CRLF line ends, the CR and LF in separate writes
      for (const event of events) {
        res.write(`data: ${JSON.stringify(event)}\r\n\r`);
        res.write("\n");
      }
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push({
      close: () => new Promise<void>((r) => server.close(() => r())),
    });
    const port = (server.address() as { port: number }).port;
    const transport = createHttpSseTransport(`http://127.0.0.1:${port}/acp`);
    const client = new AcpClient(transport);
    try {
      await client.initialize();
      expect(transport.connectionId).toBeUndefined();
      const { sessionId } = await client.newSession({ cwd: "/" });
      const turn = await client.prompt(sessionId, "x");
      expect(turn.text).toBe("one two");
      expect(seen.map((s) => s.session)).toEqual([undefined, "legacy_1", "legacy_1"]);
    } finally {
      client.dispose();
      await transport.closed;
    }
  });
});

describe("replies in the POST's response: nothing left hanging", () => {
  const replyFetch = (answer: (call: Call) => Response) => {
    const calls: Call[] = [];
    const fetchFn: FetchLike = async (_input, init) => {
      const call: Call = {
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers as HeadersInit),
        body: typeof init?.body === "string" ? (JSON.parse(init.body) as Rpc) : undefined,
        signal: init?.signal ?? undefined,
      };
      calls.push(call);
      if (call.body?.method === "initialize") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: call.body.id,
            result: { protocolVersion: 2, info: { name: "r", version: "1" }, capabilities: {} },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return answer(call);
    };
    return { fetchFn, calls };
  };
  const sse = (events: object[]) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });

  test("an event stream that ends without the answer fails the request", async () => {
    const { fetchFn } = replyFetch(() =>
      sse([{ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: {} } }]),
    );
    using client = new AcpClient(createHttpSseTransport("http://x/acp", { fetch: fetchFn }));
    await client.initialize();
    await expect(client.request("session/list", {})).rejects.toThrow(/no answer/);
  });

  test("an empty 202 for a request fails it; for a notification it is fine", async () => {
    const { fetchFn } = replyFetch(() => new Response(null, { status: 202 }));
    using client = new AcpClient(createHttpSseTransport("http://x/acp", { fetch: fetchFn }));
    await client.initialize();
    await expect(client.request("session/list", {})).rejects.toThrow(/no answer/);
    await client.notify("session/cancel", { sessionId: "s" });
  });

  describe("a response that ends before its turn", () => {
    const update = (sessionId: string, u: object) => ({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: u },
    });
    const idle = (sessionId: string) =>
      update(sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    const half = (sessionId: string) =>
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: "a1",
        content: { type: "text", text: "Half" },
      });
    /** Each prompt gets a response the test writes to; everything else an empty result. */
    const scripted = () => {
      const prompts: { ack: object; body: ReadableStreamDefaultController<Uint8Array>; say: (m: object) => void }[] =
        [];
      const { fetchFn } = replyFetch((call) => {
        const { id, method } = call.body!;
        const answer = (result: object) => ({ jsonrpc: "2.0", id, result });
        if (method === "session/new") return Response.json(answer({ sessionId: "s" }));
        if (method !== "session/prompt") return Response.json(answer({}));
        const stream = new ReadableStream<Uint8Array>({
          start(body) {
            const say = (m: object) => body.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(m)}\n\n`));
            prompts.push({ ack: answer({ messageId: `u${prompts.length}` }), body, say });
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      });
      const transport = createHttpSseTransport("http://x/acp", { fetch: fetchFn });
      let closed: unknown;
      transport.onClose?.((reason) => (closed = reason ?? "closed"));
      return { transport, prompts, closed: () => closed };
    };

    test("ends the turn with an error, and the session goes on", async () => {
      for (const reset of [false, true]) {
        const { transport, prompts, closed } = scripted();
        using store = new AcpSessionStore({ createTransport: () => transport });
        const turn = store.send("hi");
        await until(() => prompts.length === 1);
        prompts[0]!.say(prompts[0]!.ack);
        prompts[0]!.say(half("s"));
        await until(() => store.getSnapshot().messages.length === 2);
        if (reset) prompts[0]!.body.error(new Error("reset by peer"));
        else prompts[0]!.body.close();
        await turn;
        const { status, error, messages } = store.getSnapshot();
        expect(status).toBe("error");
        expect(error).toContain(reset ? "reset by peer" : "ended before the turn did");
        expect(messages.map((m) => m.text)).toEqual(["hi", "Half"]);
        const next = store.send("again");
        await until(() => prompts.length === 2);
        prompts[1]!.say(prompts[1]!.ack);
        prompts[1]!.say(idle("s"));
        prompts[1]!.body.close();
        await next;
        expect(store.getSnapshot()).toMatchObject({ status: "ready", error: null });
        expect(closed()).toBeUndefined();
      }
    });

    test("not while another response of the session is open, nor after idle", async () => {
      const { transport, prompts, closed } = scripted();
      using client = new AcpClient(transport);
      await client.initialize();
      const ended: string[] = [];
      client.onUpdate(({ sessionId, update: u }) => {
        if (u.sessionUpdate === "state_update" && u.state === "idle") ended.push(`${sessionId}: ${u.stopReason}`);
      });
      const send = (sessionId: string) =>
        client.request("session/prompt", { sessionId, prompt: [] }).then(settle, () => {});
      // Steered in: its response is over at once, the turn goes on in the first one.
      const sent = [send("s"), send("s"), send("other")];
      await until(() => prompts.length === 3);
      const [first, steered, other] = prompts as [(typeof prompts)[0], (typeof prompts)[0], (typeof prompts)[0]];
      first.say(first.ack);
      steered.say(steered.ack);
      steered.body.close();
      // An agent may even end the turn before it acknowledges the prompt.
      other.say(idle("other"));
      other.say(other.ack);
      other.body.close();
      await Promise.all(sent);
      await settle();
      expect(ended).toEqual(["other: end_turn"]);
      first.say(idle("s"));
      first.body.close();
      await settle();
      expect(ended).toEqual(["other: end_turn", "s: end_turn"]);
      // The other session's response cannot bring the end of this one's turn, and goes on.
      const more = [send("s"), send("other")];
      await until(() => prompts.length === 5);
      prompts[4]!.say(prompts[4]!.ack);
      prompts[3]!.say(prompts[3]!.ack);
      await Promise.all(more);
      prompts[3]!.body.close();
      await until(() => ended.length === 3);
      prompts[4]!.say(idle("other"));
      prompts[4]!.body.close();
      await until(() => ended.length === 4);
      expect(ended.slice(2)).toEqual(["s: error", "other: end_turn"]);
      expect(closed()).toBeUndefined();
    });

    test("the answer of a v1 agent ends the turn, also without a stopReason", async () => {
      const fetchFn: FetchLike = async (_input, init) => {
        const { id, method } = JSON.parse(init!.body as string) as Rpc;
        if (method === "session/prompt")
          return sse([
            update("s", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } }),
            { jsonrpc: "2.0", id, result: {} },
          ]);
        const result =
          method === "initialize"
            ? { protocolVersion: 1, agentInfo: { name: "a", version: "1" }, agentCapabilities: {} }
            : { sessionId: "s" };
        return Response.json({ jsonrpc: "2.0", id, result });
      };
      using store = new AcpSessionStore({
        createTransport: () => createHttpSseTransport("http://x/acp", { fetch: fetchFn }),
      });
      await store.send("one");
      await settle();
      await store.send("two");
      const { status, error, messages } = store.getSnapshot();
      expect({ status, error }).toEqual({ status: "ready", error: null });
      expect(messages.map((m) => m.text)).toEqual(["one", "Hello", "two", "Hello"]);
      expect(messages[1]!.stopReason).toBe("end_turn");
    });
  });

  test("a listener that throws lets go of the response", async () => {
    let cancelled = false;
    const { fetchFn } = replyFetch(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","method":"x"}\n\n'));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    const transport = createHttpSseTransport("http://x/acp", { fetch: fetchFn });
    const answers: JsonRpcMessage[] = [];
    transport.onMessage((m) => {
      answers.push(m);
      if ("method" in m && m.method === "x") throw new Error("listener failed");
    });
    await transport.send(initialize);
    await transport.send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: {} });
    await settle();
    expect(cancelled).toBe(true);
    // The request is answered with the error instead of waiting.
    expect(answers.some((m) => "error" in m && m.id === 2)).toBe(true);
    transport.close();
  });
});

describe("readSseStream line ends", () => {
  test("CR, LF and CRLF all end lines, also when split across chunks", async () => {
    const received: JsonRpcMessage[] = [];
    const encoder = new TextEncoder();
    const parts = [
      'data: {"jsonrpc":"2.0","method":"a"}\r',
      "\n\r",
      '\ndata: {"jsonrpc":"2.0",',
      '"method":"b"}\n\n: keep-alive\n\ndata: {"jsonrpc":"2.0","method":"c"}\r\r',
    ];
    const fetchFn = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const p of parts) controller.enqueue(encoder.encode(p));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const transport = createHttpSseTransport("http://example.invalid/acp", { fetch: fetchFn });
    transport.onMessage((m) => received.push(m));
    await transport.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await new Promise((r) => setTimeout(r, 10));
    expect(received.map((m) => (m as { method?: string }).method)).toEqual(["a", "b", "c"]);
    transport.close();
  });
});
