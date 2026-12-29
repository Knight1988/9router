// Live smoke test against api.techopenclaw.com. Skipped unless TOC_API_KEY is set.
//   TOC_API_KEY=toc-... npx vitest run --config tests/vitest.config.js tests/unit/techopenclaw-live.test.js
// Optional: TOC_OUT_DIR (default os.tmpdir()), TOC_TTS_MODEL (default tts-avevoice/Aanya), TOC_IMAGE_MODEL (default gpt-image-2).
import { describe, it, expect } from "vitest";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { getTtsAdapter } from "open-sse/handlers/ttsProviders/index.js";
import { getImageAdapter } from "open-sse/handlers/imageProviders/index.js";

const apiKey = process.env.TOC_API_KEY;
const ttsModel = process.env.TOC_TTS_MODEL || "tts-avevoice/Aanya";
const imageModel = process.env.TOC_IMAGE_MODEL || "gpt-image-2";
const outDir = process.env.TOC_OUT_DIR || tmpdir();

describe.skipIf(!apiKey)("techopenclaw live", () => {
  it("tts returns playable audio", async () => {
    const r = await getTtsAdapter("techopenclaw").synthesize(
      "Xin chào, đây là bài kiểm tra.", ttsModel, { apiKey }, "mp3", { language: "vi", options: {} },
    );
    const buf = Buffer.from(r.base64, "base64");
    writeFileSync(`${outDir}/toc-tts.${r.format}`, buf);
    console.log("TTS", ttsModel, r.format, buf.length, "bytes ->", `${outDir}/toc-tts.${r.format}`);
    expect(buf.length).toBeGreaterThan(1000);
  }, 120000);

  it("image generation returns an image", async () => {
    const a = getImageAdapter("techopenclaw");
    const res = await fetch(a.buildUrl(), {
      method: "POST",
      headers: a.buildHeaders({ apiKey }),
      body: JSON.stringify(a.buildBody(imageModel, { prompt: "a red cube on a white background", size: "1024x1024", n: 1 })),
    });
    const text = await res.text();
    console.log("IMAGE", imageModel, res.status, text.replace(/"b64_json":"[^"]{100,}"/, '"b64_json":"<omitted>"').slice(0, 300));
    expect(res.status).toBe(200);
    const item = JSON.parse(text).data?.[0];
    expect(item?.b64_json || item?.url).toBeTruthy();
    if (item.b64_json) {
      const png = `${outDir}/toc-image.png`;
      writeFileSync(png, Buffer.from(item.b64_json, "base64"));
      console.log("IMAGE saved ->", png);
    }
  }, 300000);
});
