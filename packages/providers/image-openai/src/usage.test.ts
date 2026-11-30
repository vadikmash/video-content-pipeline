import { afterEach, describe, expect, it, vi } from "vitest";
import type { BlobStore, UsageReport } from "@vcp/core";
import { create, imageUsageUnits } from "./index";

/** 1x1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

describe("image-openai usage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("splits input into text and image tokens and output into image tokens", () => {
    expect(imageUsageUnits({ usage: { input_tokens: 70, output_tokens: 1372, input_tokens_details: { text_tokens: 60, image_tokens: 10 } } }))
      .toEqual({ textInputTokens: 60, imageInputTokens: 10, imageOutputTokens: 1372 });
    expect(imageUsageUnits({ usage: { input_tokens: 55, output_tokens: 1372 } }))
      .toEqual({ textInputTokens: 55, imageInputTokens: 0, imageOutputTokens: 1372 });
    expect(imageUsageUnits({ data: [] })).toBeUndefined();
  });

  it("reports one generation and nothing for a cached retry", async () => {
    const saved = new Map<string, Uint8Array>();
    const blob = {
      id: "memory",
      async put(key, bytes, contentType) { saved.set(key, bytes); return { key, contentType, size: bytes.byteLength }; },
      async get(ref) {
        const bytes = saved.get(ref.key);
        if (!bytes) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return bytes;
      },
      async url(ref) { return ref.key; },
    } satisfies BlobStore;
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(
      { data: [{ b64_json: PNG.toString("base64") }], usage: { input_tokens: 60, output_tokens: 1372, input_tokens_details: { text_tokens: 60, image_tokens: 0 } } },
      { headers: { "x-request-id": "req_img" } },
    ));
    vi.stubGlobal("fetch", fetch);
    const usage: UsageReport[] = [];
    const images = create({ options: {}, env: { OPENAI_API_KEY: "test" }, blob, usage: (u) => usage.push(u) });
    await images.generate("a moon", { width: 1080, height: 1920, requestId: "scene-1" });
    await images.generate("a moon", { width: 1080, height: 1920, requestId: "scene-1" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(usage).toEqual([{ port: "ImageGen", provider: "image-openai", model: "gpt-image-2", requestId: "req_img", units: { textInputTokens: 60, imageInputTokens: 0, imageOutputTokens: 1372 } }]);
  });
});
