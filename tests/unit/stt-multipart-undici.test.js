import { describe, it, expect, vi, afterEach } from "vitest";
import { handleSttCore } from "open-sse/handlers/sttCore.js";

// sttCore.js uses proxyAwareFetch from proxyFetch module (not globalThis.fetch).
// Mock the module so the stub intercepts the STT request.
vi.mock("open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
  proxyAwareRawFetch: vi.fn(),
}));
const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");

describe("STT multipart FormData", () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it("builds OpenAI-compatible multipart payload with file and model", async () => {
    let capturedBody = null;
    proxyAwareFetch.mockImplementation(async (_url, opts) => {
      capturedBody = opts.body;
      return new Response(JSON.stringify({ text: "transcribed speech" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const form = new FormData();
    form.set("model", "whisper-1");
    form.set("file", new File([new Uint8Array([0, 1, 2])], "audio.wav", { type: "audio/wav" }));
    form.set("language", "uk");

    const result = await handleSttCore({
      provider: "openai",
      model: "whisper-1",
      formData: form,
      credentials: { apiKey: "test-key" },
      sttConfig: {
        baseUrl: "https://api.openai.com/v1/audio/transcriptions",
        authType: "bearer",
        format: "openai",
      },
    });

    expect(result.success).toBe(true);
    expect(capturedBody).toBeDefined();
    expect(capturedBody.get("model")).toBe("whisper-1");
    expect(capturedBody.get("language")).toBe("uk");
    const filePart = capturedBody.get("file");
    expect(filePart).toBeDefined();
    expect(filePart.name).toBe("audio.wav");
  });
});
