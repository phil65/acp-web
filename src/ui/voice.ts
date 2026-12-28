/**
 * Voice calls with agents that offer them the way agentpool does: `agentCapabilities._meta.agentpool`
 * has `realtime.transports: ["webrtc"]`, and `_agentpool/realtime/start` answers a WebRTC offer. Only the
 * signaling goes over ACP; the audio flows between the browser and the agent's backend. What the user
 * asks for in a call shows as turns of the session.
 *
 * The chat loads this module with the first call.
 */
import type { AcpClient } from "../client.js";

const START = "_agentpool/realtime/start";
const STOP = "_agentpool/realtime/stop";
const EVENT = "_agentpool/realtime/event";

/** What someone says: pieces to append, then the whole text (`final`). */
export interface VoiceTranscript {
  role: "user" | "assistant";
  text: string;
  final: boolean;
}

export interface VoiceCallOptions {
  client: AcpClient;
  sessionId: string;
  /** The audio flows: the user can talk. */
  onConnected(): void;
  onTranscript(transcript: VoiceTranscript): void;
  /** The call is over, called once; `error` when it failed or the agent ended it. The microphone is off by then. */
  onEnd(error: string | null): void;
}

export interface VoiceCall {
  hangUp(): void;
}

function microphoneError(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError") return "The page may not use the microphone.";
  if (name === "NotFoundError") return "No microphone was found.";
  return `The microphone can't be used: ${err instanceof Error ? err.message : String(err)}`;
}

/** Asks for the microphone and calls the agent; every end, also a failure, goes to `onEnd`. */
export function startVoiceCall({ client, sessionId, ...on }: VoiceCallOptions): VoiceCall {
  let over = false;
  /** The agent took the call. */
  let taken = false;
  let agentError: string | null = null;
  let microphone: MediaStream | null = null;
  let peer: RTCPeerConnection | null = null;
  const speaker = new Audio();
  speaker.autoplay = true;

  const stop = () => {
    if (!client.closed) client.request(STOP, { sessionId }).catch(() => {});
  };
  const end = (error: string | null, byAgent = false) => {
    if (over) return;
    over = true;
    offEvents();
    offClose();
    for (const track of microphone?.getTracks() ?? []) track.stop();
    peer?.close();
    speaker.srcObject = null;
    if (taken && !byAgent) stop();
    on.onEnd(error);
  };

  const offClose = client.onClose(() => end(null));
  const offEvents = client.onNotification((method, params) => {
    const { sessionId: id, event } = (params ?? {}) as { sessionId?: string; event?: Record<string, unknown> };
    if (method !== EVENT || id !== sessionId || !event) return;
    const { type, role, text, message, reason } = event;
    if (type === "transcript" && (role === "user" || role === "assistant") && typeof text === "string") {
      agentError = null; // the call went on
      on.onTranscript({ role, text, final: event.final === true });
    } else if (type === "error") agentError = typeof message === "string" ? message : null;
    else if (type === "closed")
      end(agentError ?? `The agent ended the call${reason ? ` (${String(reason)})` : ""}.`, true);
  });

  const connect = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (over) return stream.getTracks().forEach((track) => track.stop());
      microphone = stream;
    } catch (err) {
      return end(microphoneError(err));
    }
    try {
      const pc = (peer = new RTCPeerConnection());
      for (const track of microphone.getTracks()) pc.addTrack(track, microphone);
      pc.createDataChannel("oai-events"); // the backend expects it
      pc.addEventListener("track", (e) => {
        speaker.srcObject = e.streams[0] ?? new MediaStream([e.track]);
      });
      pc.addEventListener("connectionstatechange", () => {
        if (over) return;
        if (pc.connectionState === "connected") on.onConnected();
        if (pc.connectionState === "failed") end("The audio connection failed.");
      });
      await pc.setLocalDescription(await pc.createOffer());
      if (over) return;
      const { sdp } = await client.request<{ sdp: string }>(START, { sessionId, sdp: pc.localDescription!.sdp });
      taken = true;
      // Hung up meanwhile: only now is there a call to end. Never before, as the session can be in
      // the call of another client, which is why the agent would refuse this one.
      if (over) return stop();
      await pc.setRemoteDescription({ type: "answer", sdp });
    } catch (err) {
      end(`The call could not start: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  void connect();
  return { hangUp: () => end(null) };
}
