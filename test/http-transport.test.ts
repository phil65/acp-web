import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  AcpClient,
  AcpError,
  approveAllPermissions,
  createHttpSseTransport,
  type JsonRpcMessage,
  type SessionUpdateNotification,
} from "../src/index.js";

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
async function startStreamableServer() {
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
  const askClient = (sid: string, method: string, params: Rpc) =>
    new Promise<Rpc>((resolve) => {
      const id = ++agentRequests;
      waiting.set(id, { session: sid, resolve });
      sessionBox(sid).push({ jsonrpc: "2.0", id, method, params: { sessionId: sid, ...params } });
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
      if (sessionHeader !== entry.session) log.errors.push(`response ${String(msg.id)} without session`);
      waiting.delete(msg.id);
      entry.resolve(msg);
      return;
    }
    const reply = (box: Mailbox, result: unknown) =>
      box.push({ jsonrpc: "2.0", id: msg.id, result });
    switch (msg.method) {
      case "session/new": {
        const sid = `sess_${++sessions}`;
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

async function setup() {
  const server = await startStreamableServer();
  servers.push(server);
  const transport = createHttpSseTransport(server.url, {
    headers: { Authorization: "Bearer test-key" },
  });
  const client = new AcpClient(transport, { onPermissionRequest: approveAllPermissions });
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

      const [ta, tb] = await Promise.all([
        client.prompt(a.sessionId, "a"),
        client.prompt(b.sessionId, "b"),
      ]);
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
      expect(server.log.gets.map((g) => g.session ?? "connection").sort()).toEqual([
        "connection",
        "sess_1",
        "sess_2",
      ]);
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
    expect(server.connection.main.res).toBeUndefined();
    expect([...server.connection.sessions.values()].every((box) => !box.res)).toBe(true);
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
      for (const event of events) res.write(`data: ${JSON.stringify(event)}\r\n\r`), res.write("\n");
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
