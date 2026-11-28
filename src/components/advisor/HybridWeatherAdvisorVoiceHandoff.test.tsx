// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HybridWeatherAdvisor } from "@/components/advisor/HybridWeatherAdvisor";
import { makeWeatherBundle } from "@/lib/test-fixtures/weather-bundle";
import { usePreferencesStore } from "@/stores/preferencesStore";

const mockGenerateHybridWeatherBriefing = vi.fn();
const mockStartVoiceInput = vi.fn();
const mockSpeakAdvisorReply = vi.fn();

vi.mock("@/lib/ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai")>();
  return {
    ...actual,
    detectOnDeviceAvailability: async () => "unavailable",
    generateHybridWeatherBriefing: (...args: unknown[]) =>
      mockGenerateHybridWeatherBriefing(...args),
    isFirebaseAiConfigured: () => true,
  };
});

vi.mock("@/lib/ai/advisor-voice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/advisor-voice")>();
  return {
    ...actual,
    supportsHandsFreeVoice: (language: string) => language === "en",
    // Fixed readiness: these tests target the speak-to-listen handoff
    // decision, not the capability fetch wiring covered elsewhere.
    isVoiceInputSupported: () => true,
    isVoiceOutputSupported: () => true,
    startVoiceInput: (...args: unknown[]) => mockStartVoiceInput(...args),
    speakAdvisorReply: (...args: unknown[]) => mockSpeakAdvisorReply(...args),
  };
});

function briefingResult(text: string) {
  return {
    ok: true,
    data: {
      text,
      source: "cloud",
      model: "gemini-3.8-flash",
      generatedAt: "2026-11-28T09:00:00Z",
      usedCachedWeather: false,
    },
  };
}

describe("typed question with voice mode opens the mic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    usePreferencesStore.setState({ voiceMode: false, uiLanguage: "en" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          data: { lugandaTts: true, lugandaStt: true, englishNeuralTts: true },
        }),
      })),
    );
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    mockGenerateHybridWeatherBriefing.mockImplementation(async () =>
      briefingResult("Dry morning in Kampala. Good conditions for drying maize."),
    );
    mockSpeakAdvisorReply.mockReturnValue(true);
    mockStartVoiceInput.mockReturnValue({ abort: vi.fn(), stop: vi.fn() });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    usePreferencesStore.setState({ voiceMode: false, uiLanguage: "en" });
  });

  it("listens during the spoken reply and submits a spoken one as the follow-up", async () => {
    act(() => {
      usePreferencesStore.setState({ voiceMode: true });
    });
    render(<HybridWeatherAdvisor weather={makeWeatherBundle()} />);
    fireEvent.click(screen.getByTestId("advisor-launcher"));
    await waitFor(() => {
      expect(screen.getByTestId("advisor-runtime-badge")).toHaveTextContent("Cloud");
    });
    // The mic button only renders once voice readiness resolved, so this
    // also guarantees a fresh briefing closure before sending.
    await waitFor(() => {
      expect(screen.getByTestId("advisor-voice-button")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(mockGenerateHybridWeatherBriefing).toHaveBeenCalledTimes(1);
    });

    await waitFor(() => {
      expect(mockSpeakAdvisorReply).toHaveBeenCalled();
    });
    // A during-reply listen is the only session started with recorded
    // fallback off (recording would capture the app's own voice).
    expect(mockStartVoiceInput).toHaveBeenCalledTimes(1);
    expect(mockStartVoiceInput).toHaveBeenCalledWith(
      expect.objectContaining({ allowRecordedFallback: false }),
    );

    const firstCall = mockStartVoiceInput.mock.calls[0]?.[0] as {
      onFinal: (text: string) => void;
    };
    await act(async () => {
      firstCall.onFinal("one");
    });

    await waitFor(() => {
      expect(mockGenerateHybridWeatherBriefing).toHaveBeenCalledTimes(2);
    });
  });

  it("leaves Luganda tap to talk with no mic even in voice mode", async () => {
    act(() => {
      usePreferencesStore.setState({ voiceMode: true, uiLanguage: "lg" });
    });
    const { container } = render(<HybridWeatherAdvisor weather={makeWeatherBundle()} />);
    fireEvent.click(screen.getByTestId("advisor-launcher"));
    await waitFor(() => {
      expect(screen.getByTestId("advisor-runtime-badge")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByTestId("advisor-voice-button")).toBeInTheDocument();
    });

    // Submit the form directly: the send button label is localized in Luganda.
    fireEvent.submit(container.querySelector("form") as HTMLFormElement);
    await waitFor(() => {
      expect(mockGenerateHybridWeatherBriefing).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(mockSpeakAdvisorReply).toHaveBeenCalled();
    });

    expect(mockStartVoiceInput).not.toHaveBeenCalled();
  });

  it("stays silent with no mic when voice mode is off", async () => {
    render(<HybridWeatherAdvisor weather={makeWeatherBundle()} />);
    fireEvent.click(screen.getByTestId("advisor-launcher"));
    await waitFor(() => {
      expect(screen.getByTestId("advisor-runtime-badge")).toHaveTextContent("Cloud");
    });

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(mockGenerateHybridWeatherBriefing).toHaveBeenCalledTimes(1);
    });

    expect(mockSpeakAdvisorReply).not.toHaveBeenCalled();
    expect(mockStartVoiceInput).not.toHaveBeenCalled();
  });
});
