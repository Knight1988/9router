import { describe, it, expect, vi, afterEach } from "vitest";
import { PROVIDER_MEDIA, PROVIDER_MODELS } from "open-sse/providers/index.js";
import { AI_PROVIDERS, getProvidersByKind } from "@/shared/constants/providers.js";
import { getImageAdapter } from "open-sse/handlers/imageProviders/index.js";
import { getVideoAdapter } from "open-sse/handlers/videoProviders/index.js";
import { getTtsAdapter } from "open-sse/handlers/ttsProviders/index.js";
import { getVideoConfig } from "open-sse/handlers/videoCore.js";

const byKind = (kind) => PROVIDER_MODELS.techopenclaw.filter((m) => m.kind === kind);

afterEach(() => vi.unstubAllGlobals());

describe("techopenclaw media registration", () => {
  it("declares tts, image and video service kinds alongside llm", () => {
    expect(AI_PROVIDERS.techopenclaw.serviceKinds).toEqual(["llm", "tts", "image", "video"]);
    for (const kind of ["tts", "image", "video"]) {
      expect(getProvidersByKind(kind).map((p) => p.id)).toContain("techopenclaw");
    }
  });

  it("exposes media endpoints through PROVIDER_MEDIA", () => {
    expect(PROVIDER_MEDIA.techopenclaw.ttsConfig.baseUrl).toBe("https://api.techopenclaw.com/v1/audio/speech");
    expect(PROVIDER_MEDIA.techopenclaw.imageConfig.baseUrl).toBe("https://api.techopenclaw.com/v1/images/generations");
    expect(getVideoConfig("techopenclaw").baseUrl).toBe("https://api.techopenclaw.com/v1/videos");
  });

  it("ships tts, image and video models tagged with their kind", () => {
    expect(byKind("tts").map((m) => m.id)).toContain("tts-avevoice-1.5-max");
    expect(byKind("image").map((m) => m.id)).toContain("gpt-image-2");
    expect(byKind("video").map((m) => m.id)).toContain("seedance_2.5");
    // Chat models stay untagged so LLM pickers keep treating them as llm.
    expect(PROVIDER_MODELS.techopenclaw.find((m) => m.id === "claude-opus-5-5").kind).toBeUndefined();
  });

  it("registers adapters for all three kinds", () => {
    expect(getImageAdapter("techopenclaw")).toBeTruthy();
    expect(getVideoAdapter("techopenclaw")).toBeTruthy();
    expect(getTtsAdapter("techopenclaw")).toBeTruthy();
  });
});

describe("techopenclaw adapters", () => {
  it("image adapter posts to /v1/images/generations with a bearer key", () => {
    const adapter = getImageAdapter("techopenclaw");
    expect(adapter.buildUrl()).toBe("https://api.techopenclaw.com/v1/images/generations");
    expect(adapter.buildHeaders({ apiKey: "toc-x" }).Authorization).toBe("Bearer toc-x");
    expect(adapter.buildBody("gpt-image-2", { prompt: "cat", size: "1024x1024" })).toMatchObject({ model: "gpt-image-2", prompt: "cat" });
  });

  it("video adapter creates at the collection root and polls /videos/{id}", () => {
    const adapter = getVideoAdapter("techopenclaw");
    const config = getVideoConfig("techopenclaw");
    const create = adapter.buildRequest({ config, action: "generations", rawBody: "{}", contentType: "application/json", token: "toc-x" });
    expect(create).toMatchObject({ method: "POST", url: "https://api.techopenclaw.com/v1/videos", body: "{}" });
    expect(create.headers.Authorization).toBe("Bearer toc-x");
    const poll = adapter.buildRequest({ config, requestId: "video_abc", token: "toc-x" });
    expect(poll).toMatchObject({ method: "GET", url: "https://api.techopenclaw.com/v1/videos/video_abc" });
    expect(adapter.buildRequest({ config, action: "edits", token: "t" }).error).toMatch(/generations/);
  });

  it("tts adapter sends model, voice and language and returns base64 mp3", async () => {
    const audio = new Uint8Array(200).fill(1);
    const fetchMock = vi.fn(async () => new Response(audio, { status: 200, headers: { "content-type": "audio/mpeg" } }));
    vi.stubGlobal("fetch", fetchMock);
    const out = await getTtsAdapter("techopenclaw").synthesize(
      "xin chao", "tts-avevoice/Aanya", { apiKey: "toc-x" }, "mp3", { language: "vi", options: {} },
    );
    expect(out.format).toBe("mp3");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.techopenclaw.com/v1/audio/speech");
    expect(JSON.parse(init.body)).toEqual({ model: "tts-avevoice", input: "xin chao", voice: "Aanya", language: "vi" });
    expect(init.headers.Authorization).toBe("Bearer toc-x");
  });

  it("tts adapter accepts a cloned voice object and rejects a missing voice", async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array(200), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = getTtsAdapter("techopenclaw");
    await adapter.synthesize("hi", "tts-avevoice-1.5-max", { apiKey: "k" }, "mp3", { options: { voice: { id: "clone-1" } } });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ model: "tts-avevoice-1.5-max", voice: { id: "clone-1" } });
    await expect(adapter.synthesize("hi", "tts-avevoice-1.5-max", { apiKey: "k" }, "mp3", {})).rejects.toThrow(/voice/);
  });
});
