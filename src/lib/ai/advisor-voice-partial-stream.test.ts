// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const streamSpeechWithFirebaseAi = vi.fn();
const isFirebaseNeuralTtsAvailable = vi.fn();
const synthesizeSpeechWithFirebaseAi = vi.fn();

/** Mirrors the real player: playback only starts once enough PCM arrives to
    fill the jitter buffer (about 5280 bytes at 24 kHz), not on the first byte. */
const PLAYBACK_START_BYTES = 5280;

type FinishMode = "resolve" | "reject" | "deferred";
let finishMode: FinishMode = "resolve";
const deferredFinishResolvers: Array<() => void> = [];

interface FakePcmSession {
  pushedBytes: number;
  finished: boolean;
  aborted: boolean;
}

const createdSessions: FakePcmSession[] = [];

vi.mock("@/lib/ai/firebase-tts", () => ({
  isFirebaseNeuralTtsAvailable: () => isFirebaseNeuralTtsAvailable(),
  synthesizeSpeechWithFirebaseAi: (...args: unknown[]) => synthesizeSpeechWithFirebaseAi(...args),
  streamSpeechWithFirebaseAi: (...args: unknown[]) => streamSpeechWithFirebaseAi(...args),
}));

vi.mock("@/lib/ai/firebase-client", () => ({
  isFirebaseAiConfigured: () => true,
}));

vi.mock("@/lib/ai/firebase-audio-transcribe", () => ({
  transcribeEnglishAudioWithFirebaseAi: vi.fn(),
}));

vi.mock("@/lib/voice/pcm-stream-player", () => ({
  isWebAudioStreamSupported: () => true,
  primePcmStreamAudioForGesture: () => null,
  stopActivePcmStream: () => {},
  createPcmStreamSession: () => {
    const session: FakePcmSession & {
      pushPcm16: (bytes: Uint8Array) => void;
      finish: () => Promise<null>;
      abort: () => void;
      hasStartedPlayback: () => boolean;
    } = {
      pushedBytes: 0,
      finished: false,
      aborted: false,
      pushPcm16: (bytes: Uint8Array) => {
        session.pushedBytes += bytes.byteLength;
      },
      finish: () => {
        session.finished = true;
        if (finishMode === "reject") return Promise.reject(new Error("FINISH_FAILED"));
        if (finishMode === "deferred") {
          return new Promise<null>((resolve) => {
            deferredFinishResolvers.push(() => resolve(null));
          });
        }
        return Promise.resolve(null);
      },
      abort: () => {
        session.aborted = true;
      },
      hasStartedPlayback: () => session.pushedBytes >= PLAYBACK_START_BYTES,
    };
    createdSessions.push(session);
    return session;
  },
}));

import { speakAdvisorReply, stopVoiceOutput } from "@/lib/ai/advisor-voice";

const ENGLISH_SERVER_READY = {
  lugandaTts: true,
  lugandaStt: true,
  englishNeuralTts: true,
};

type StreamOptions = {
  onPcmChunk: (bytes: Uint8Array, rate: number) => void;
};

describe("partial voice stream failure", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    streamSpeechWithFirebaseAi.mockReset();
    isFirebaseNeuralTtsAvailable.mockReset();
    synthesizeSpeechWithFirebaseAi.mockReset();
    createdSessions.length = 0;
    finishMode = "resolve";
    deferredFinishResolvers.length = 0;
    URL.createObjectURL = vi.fn(() => "blob:voice");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    stopVoiceOutput();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("plays out buffered audio with no error when the stream breaks midway", async () => {
    isFirebaseNeuralTtsAvailable.mockReturnValue(true);
    streamSpeechWithFirebaseAi.mockImplementation(async (options: StreamOptions) => {
      options.onPcmChunk(new Uint8Array(6000), 24000);
      return false;
    });

    const onEnd = vi.fn();
    const onError = vi.fn();
    const started = speakAdvisorReply({
      text: "A partial voice stream still plays everything it received.",
      language: "en",
      capabilities: ENGLISH_SERVER_READY,
      onEnd,
      onError,
    });
    expect(started).toBe(true);

    await vi.waitFor(() => expect(onEnd).toHaveBeenCalled());
    expect(onError).not.toHaveBeenCalled();
    expect(createdSessions.length).toBe(1);
    expect(createdSessions[0]?.finished).toBe(true);
    expect(createdSessions[0]?.aborted).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never caches the partial clip, so a repeat still streams", async () => {
    isFirebaseNeuralTtsAvailable.mockReturnValue(true);
    streamSpeechWithFirebaseAi.mockImplementation(async (options: StreamOptions) => {
      options.onPcmChunk(new Uint8Array(6000), 24000);
      return false;
    });

    const text = "A repeated sentence after a partial stream is never a cache hit.";
    const firstEnd = vi.fn();
    speakAdvisorReply({ text, language: "en", capabilities: ENGLISH_SERVER_READY, onEnd: firstEnd });
    await vi.waitFor(() => expect(firstEnd).toHaveBeenCalled());

    const secondEnd = vi.fn();
    speakAdvisorReply({ text, language: "en", capabilities: ENGLISH_SERVER_READY, onEnd: secondEnd });
    await vi.waitFor(() => expect(secondEnd).toHaveBeenCalled());

    expect(streamSpeechWithFirebaseAi).toHaveBeenCalledTimes(2);
    expect(createdSessions.length).toBe(2);
  });

  it("still reports an error when the stream fails before any audio", async () => {
    isFirebaseNeuralTtsAvailable.mockReturnValue(true);
    streamSpeechWithFirebaseAi.mockResolvedValue(false);
    fetchMock.mockResolvedValue({ ok: false, status: 500 });

    const onEnd = vi.fn();
    const onError = vi.fn();
    speakAdvisorReply({
      text: "A failed stream with no audio at all still reports its error.",
      language: "en",
      capabilities: ENGLISH_SERVER_READY,
      onEnd,
      onError,
    });

    await vi.waitFor(() => expect(onEnd).toHaveBeenCalled());
    expect(onError).toHaveBeenCalledTimes(1);
    expect(createdSessions[0]?.finished).toBe(false);
  });

  it("aborts cleanly when finishing the partial audio throws", async () => {
    finishMode = "reject";
    isFirebaseNeuralTtsAvailable.mockReturnValue(true);
    streamSpeechWithFirebaseAi.mockImplementation(async (options: StreamOptions) => {
      options.onPcmChunk(new Uint8Array(6000), 24000);
      return false;
    });

    const onEnd = vi.fn();
    const onError = vi.fn();
    speakAdvisorReply({
      text: "A partial stream whose finish step throws still ends cleanly.",
      language: "en",
      capabilities: ENGLISH_SERVER_READY,
      onEnd,
      onError,
    });

    await vi.waitFor(() => expect(onEnd).toHaveBeenCalled());
    expect(onError).not.toHaveBeenCalled();
    expect(createdSessions[0]?.aborted).toBe(true);
  });

  it("fires onEnd exactly once when stopped while finishing partial audio", async () => {
    finishMode = "deferred";
    isFirebaseNeuralTtsAvailable.mockReturnValue(true);
    streamSpeechWithFirebaseAi.mockImplementation(async (options: StreamOptions) => {
      options.onPcmChunk(new Uint8Array(6000), 24000);
      return false;
    });

    const onEnd = vi.fn();
    const onError = vi.fn();
    speakAdvisorReply({
      text: "Stopping during a partial play out ends the voice exactly once.",
      language: "en",
      capabilities: ENGLISH_SERVER_READY,
      onEnd,
      onError,
    });

    await vi.waitFor(() => expect(createdSessions[0]?.finished).toBe(true));
    stopVoiceOutput();
    for (const resolve of deferredFinishResolvers) resolve();
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
