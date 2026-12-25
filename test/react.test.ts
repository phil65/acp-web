import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import { StrictMode, act, createElement } from "react";
import type { AcpTransport, JsonRpcMessage } from "../src/index.js";
import type { UseAcpSessionOptions, UseAcpSessionResult } from "../src/react.js";

GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { createRoot } = await import("react-dom/client");
const { createMemoryTransportPair } = await import("../src/index.js");
const { useAcpSession } = await import("../src/react.js");

type Msg = { id: number; method?: string; params?: { cwd?: string }; result?: { outcome?: { optionId?: string } } };

test("useAcpSession calls the callbacks of the last render, and connects with its options", async () => {
  const connections: string[] = [];
  const cwds: unknown[] = [];
  const answers: unknown[] = [];
  const updates: string[] = [];
  let ask!: () => Promise<void>;
  let drop!: () => void;
  const transportFor = (token: string): AcpTransport => {
    connections.push(token);
    const [client, side] = createMemoryTransportPair();
    const send = (m: object) => void side.send({ jsonrpc: "2.0", ...m } as JsonRpcMessage);
    side.onMessage((raw) => {
      const { id, method, params, result } = raw as unknown as Msg;
      if (method === "initialize")
        send({ id, result: { protocolVersion: 2, info: { name: "a", version: "1" }, capabilities: { session: {} } } });
      else if (method === "session/new" || method === "session/resume") {
        cwds.push(params!.cwd);
        send({ id, result: { sessionId: "s" } });
      } else if (!method) answers.push(result?.outcome?.optionId);
    });
    ask = async () => {
      const options = ["yes", "no"].map((optionId) => ({ optionId, name: optionId, kind: "allow_once" }));
      send({ id: 7, method: "session/request_permission", params: { sessionId: "s", title: "x", options } });
      const update = { sessionUpdate: "state_update", state: "idle" };
      send({ method: "session/update", params: { sessionId: "s", update } });
      await new Promise((r) => setTimeout(r, 0));
    };
    drop = () => side.close();
    return client;
  };

  let session!: UseAcpSessionResult;
  function App(props: { name: string; answer?: string; resetKey?: string }) {
    const { name, answer, resetKey } = props;
    const options: UseAcpSessionOptions = {
      resetKey,
      createTransport: () => transportFor(name),
      sessionParams: { cwd: `/${name}` },
      onUpdate: () => void updates.push(name),
      clientOptions: answer
        ? { onPermissionRequest: () => ({ outcome: { outcome: "selected", optionId: answer } }) }
        : undefined,
    };
    session = useAcpSession(options);
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (props: { name: string; answer?: string; resetKey?: string }) =>
    act(async () => root.render(createElement(StrictMode, null, createElement(App, props))));

  await render({ name: "first", answer: "yes" });
  const { store } = session;
  await act(() => session.connect());
  await act(() => ask());
  await render({ name: "second", answer: "no" });
  await act(() => ask());
  await render({ name: "third" }); // no handler any more: rejected
  await act(() => ask());
  expect(answers).toEqual(["yes", "no", undefined]);
  expect(updates).toEqual(["first", "second", "third"]);

  // The same store connects again with the options of now.
  await act(async () => drop());
  await act(() => session.connect());
  expect(session.store).toBe(store);
  expect([connections, cwds]).toEqual([
    ["first", "third"],
    ["/first", "/third"],
  ]);
  await render({ name: "fourth", resetKey: "new" });
  await act(() => session.connect());
  expect(session.store).not.toBe(store);
  expect(connections.at(-1)).toBe("fourth");
  await act(async () => root.unmount());
});
