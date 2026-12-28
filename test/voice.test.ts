import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { JsonRpcMessage } from "../src/index.js";
import type { AcpChatOptions } from "../src/ui/index.js";

GlobalRegistrator.register({ url: "https://demo.example/" });
afterAll(() => GlobalRegistrator.unregister());

const { createMemoryTransportPair } = await import("../src/index.js");
const { mountAcpChat } = await import("../src/ui/index.js");

const until = async (cond: () => unknown, ms = 3000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

// ----- a browser with a microphone and WebRTC ------------------------------------------------
class FakeTrack {
  stopped = false;
  stop() {
    this.stopped = true;
  }
}

class FakePeer extends EventTarget {
  static last: FakePeer;
  connectionState = "new";
  localDescription: { sdp: string } | null = null;
  answer: { type: string; sdp: string } | null = null;
  tracks: unknown[] = [];
  channels: string[] = [];
  constructor() {
    super();
    FakePeer.last = this;
  }
  addTrack(track: unknown) {
    this.tracks.push(track);
  }
  createDataChannel(name: string) {
    this.channels.push(name);
  }
  async createOffer() {
    return { type: "offer", sdp: "the offer" };
  }
  async setLocalDescription(offer: { sdp: string }) {
    this.localDescription = offer;
  }
  async setRemoteDescription(answer: { type: string; sdp: string }) {
    this.answer = answer;
  }
  close() {
    this.connectionState = "closed";
  }
  become(state: string) {
    this.connectionState = state;
    this.dispatchEvent(new Event("connectionstatechange"));
  }
}

let track: FakeTrack;
let getUserMedia: () => Promise<unknown>;

beforeEach(() => {
  track = new FakeTrack();
  getUserMedia = async () => ({ getTracks: () => [track] });
  Object.assign(globalThis, { RTCPeerConnection: FakePeer });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: () => getUserMedia() },
  });
});

const VOICE = { agentpool: { realtime: { transports: ["webrtc"] } } };

type Answer = { result?: unknown; error?: { code: number; message: string } };

async function chatWith(
  options: AcpChatOptions = {},
  meta: object | null = VOICE,
  start: () => Promise<Answer> = async () => ({ result: { sdp: "the answer" } }),
) {
  const [client, side] = createMemoryTransportPair();
  const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
  const calls: { method: string; params: unknown }[] = [];
  side.onMessage(async (raw) => {
    const { id, method, params } = raw as unknown as { id: number; method: string; params: unknown };
    if (method === "initialize")
      send({
        id,
        result: {
          protocolVersion: 2,
          info: { name: "a", version: "1" },
          capabilities: { session: {}, ...(meta && { _meta: meta }) },
        },
      });
    if (method === "session/new") send({ id, result: { sessionId: "s" } });
    if (!method?.startsWith("_agentpool/")) return;
    calls.push({ method, params });
    send({ id, ...(method.endsWith("/start") ? await start() : { result: {} }) });
  });
  const element = document.createElement("div");
  document.body.append(element);
  const chat = mountAcpChat(element, {
    storage: null,
    modes: ["http"],
    defaultSettings: { httpUrl: "https://agent.example" },
    createTransport: () => client,
    ...options,
  });
  await chat.connect();
  const button = () =>
    Array.from(chat.shadowRoot.querySelectorAll<HTMLButtonElement>(".composer-actions button")).find(
      (b) => !b.hidden && ["Talk", "Hang up"].includes(b.textContent ?? ""),
    );
  return {
    chat,
    calls,
    button,
    side,
    methods: () => calls.map((c) => c.method.split("/").at(-1)),
    event: (event: object, sessionId = "s") =>
      send({ method: "_agentpool/realtime/event", params: { sessionId, event } }),
    bar: () => {
      const el = chat.shadowRoot.querySelector<HTMLElement>(".voice");
      return !el || el.hidden ? null : el.textContent;
    },
    page: () => chat.shadowRoot.textContent ?? "",
  };
}

describe("voice calls", () => {
  test("the button only shows with an agent that offers calls, in a browser that can make them", async () => {
    const cases: [boolean, AcpChatOptions, object | null][] = [
      [true, {}, VOICE],
      [false, { voice: false }, VOICE],
      [false, {}, null],
      [false, {}, { agentpool: { realtime: { transports: ["websocket"] } } }],
      [false, {}, { agentpool: { realtime: "webrtc" } }],
    ];
    for (const [shown, options, meta] of cases) {
      const { chat, button } = await chatWith(options, meta);
      expect(Boolean(button())).toBe(shown);
      chat.destroy();
    }
    Object.assign(globalThis, { RTCPeerConnection: undefined });
    const { chat, button } = await chatWith();
    expect(button()).toBeUndefined();
    chat.destroy();
  });

  test("a call: offer and answer, captions, hanging up", async () => {
    const { chat, button, calls, methods, event, bar, page } = await chatWith();
    button()!.click();
    expect([button()!.textContent, bar()]).toEqual(["Hang up", "Calling…"]);
    await until(() => FakePeer.last?.answer);
    const peer = FakePeer.last;
    expect(calls).toEqual([{ method: "_agentpool/realtime/start", params: { sessionId: "s", sdp: "the offer" } }]);
    expect(peer.answer).toEqual({ type: "answer", sdp: "the answer" });
    expect([peer.tracks, peer.channels]).toEqual([[track], ["oai-events"]]);
    peer.become("connected");
    expect(bar()).toBe("Listening…");

    event({ type: "transcript", role: "user", text: " ", final: false });
    event({ type: "transcript", role: "user", text: "List the ", final: false });
    event({ type: "transcript", role: "user", text: "fils", final: false });
    event({ type: "transcript", role: "user", text: "not ours", final: false }, "other");
    await until(() => bar() === "You: List the fils");
    event({ type: "transcript", role: "user", text: "List the files", final: true });
    event({ type: "transcript", role: "assistant", text: "<b>Sure</b>", final: false });
    await until(() => bar() === "You: List the filesAgent: <b>Sure</b>");
    event({ type: "transcript", role: "assistant", text: "Sure.", final: true });
    event({ type: "transcript", role: "assistant", text: "Two files.", final: true });
    await until(() => bar() === "Agent: Sure.Agent: Two files.");

    button()!.click();
    expect([track.stopped, peer.connectionState, button()!.textContent, bar()]).toEqual([true, "closed", "Talk", null]);
    await until(() => methods().length === 2);
    expect(calls[1]).toEqual({ method: "_agentpool/realtime/stop", params: { sessionId: "s" } });
    event({ type: "closed", reason: "requested" });
    await new Promise((r) => setTimeout(r, 20));
    expect(page()).not.toContain("ended the call");
    chat.destroy();
  });

  test("the agent ends the call: the microphone is off, the reason shows, no stop is sent", async () => {
    for (const [events, message] of [
      [
        [
          { type: "error", message: "Usage limit" },
          { type: "closed", reason: "error" },
        ],
        "Usage limit",
      ],
      [[{ type: "closed", reason: null }], "The agent ended the call."],
    ] as const) {
      const { chat, button, methods, event, bar, page } = await chatWith();
      button()!.click();
      await until(() => methods().length === 1);
      for (const e of events) event(e);
      await until(() => bar() === null);
      expect(page()).toContain(message);
      expect([track.stopped, methods(), button()!.textContent]).toEqual([true, ["start"], "Talk"]);
      chat.destroy();
      track.stopped = false;
    }
  });

  test("calls that don't start: no microphone, refused by the agent, no audio connection", async () => {
    getUserMedia = async () => {
      throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    };
    const blocked = await chatWith();
    blocked.button()!.click();
    await until(() => blocked.page().includes("may not use the microphone"));
    expect([blocked.methods(), blocked.bar()]).toEqual([[], null]);
    blocked.chat.destroy();

    getUserMedia = async () => ({ getTracks: () => [track] });
    const refused = await chatWith({}, VOICE, async () => ({ error: { code: -32000, message: "No voice today" } }));
    refused.button()!.click();
    await until(() => refused.page().includes("No voice today"));
    // No stop: the session may be in another client's call.
    await new Promise((r) => setTimeout(r, 20));
    expect([refused.bar(), track.stopped, refused.methods()]).toEqual([null, true, ["start"]]);
    refused.chat.destroy();

    const silent = await chatWith();
    silent.button()!.click();
    await until(() => FakePeer.last.answer);
    FakePeer.last.become("failed");
    expect(silent.page()).toContain("The audio connection failed.");
    await until(() => silent.methods().includes("stop"));
    silent.chat.destroy();
  });

  test("hanging up early: while the browser asks for the microphone, and while the agent answers", async () => {
    let allow!: () => void;
    getUserMedia = () => new Promise((r) => (allow = () => r({ getTracks: () => [track] })));
    const asking = await chatWith();
    asking.button()!.click();
    await until(() => allow);
    asking.button()!.click();
    allow();
    await until(() => track.stopped);
    expect([asking.methods(), asking.bar()]).toEqual([[], null]);
    asking.chat.destroy();

    track = new FakeTrack();
    getUserMedia = async () => ({ getTracks: () => [track] });
    let answer!: () => void;
    const slow = await chatWith({}, VOICE, () => new Promise((r) => (answer = () => r({ result: { sdp: "late" } }))));
    slow.button()!.click();
    await until(() => slow.methods().length === 1);
    slow.button()!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(slow.methods()).toEqual(["start"]);
    answer();
    await until(() => slow.methods().includes("stop"));
    expect([FakePeer.last.answer, track.stopped, slow.bar()]).toEqual([null, true, null]);
    slow.chat.destroy();
  });

  test("the call ends with the session, the chat and the connection", async () => {
    const ends: ((c: Awaited<ReturnType<typeof chatWith>>) => void)[] = [
      (c) => c.chat.newSession(),
      (c) => c.chat.close(),
      (c) => c.chat.destroy(),
      (c) => c.side.close(),
      (c) => c.chat.store!.reset(),
    ];
    for (const end of ends) {
      track = new FakeTrack();
      const c = await chatWith({ closable: true, open: true });
      c.button()!.click();
      await until(() => FakePeer.last.answer && c.methods().length === 1);
      expect(track.stopped).toBe(false);
      end(c);
      await until(() => track.stopped);
      expect([FakePeer.last.connectionState, c.bar()]).toEqual(["closed", null]);
      c.chat.destroy();
    }
  });
});
