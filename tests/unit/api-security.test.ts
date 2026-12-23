// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";

import { GET, PATCH } from "@/app/api/[...path]/route";
import { POST } from "@/app/api/playground/huggingface/route";

const accessKey = "test-only-playground-access-key-123";

function createInferenceRequest(body: unknown, key?: string) {
  return new Request("http://localhost/api/playground/huggingface", {
    method: "POST",
    headers: key ? { Authorization: `Bearer ${key}` } : undefined,
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("server mock API", () => {
  it("blocks mock identity and mutations in production, even with the development flag", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ENABLE_SERVER_MOCK_API", "true");
    const request = new Request("http://localhost/api/auth/me");

    expect((await GET(request, { params: Promise.resolve({ path: ["auth", "me"] }) })).status).toBe(
      404,
    );
    expect(
      (await PATCH(request, { params: Promise.resolve({ path: ["teams", "id", "role"] }) })).status,
    ).toBe(404);
  });

  it("rejects subminimum metrics intervals and accepts the existing default", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ENABLE_SERVER_MOCK_API", "true");
    const context = { params: Promise.resolve({ path: ["metrics", "gpu"] }) };

    expect(
      (await GET(new Request("http://localhost/api/metrics/gpu?intervalMinutes=4"), context))
        .status,
    ).toBe(400);
    const response = await GET(new Request("http://localhost/api/metrics/gpu"), context);
    expect(response.status).toBe(200);
    expect((await response.json()).data.intervalMinutes).toBe(5);
  });
});

describe("live inference", () => {
  it("requires authorization, validates limits, and only forwards the configured model", async () => {
    vi.stubEnv("HF_TOKEN", "test-provider-token");
    vi.stubEnv("PLAYGROUND_ACCESS_KEY", accessKey);
    vi.stubEnv("HUGGINGFACE_MODEL", "configured/model");

    const upstream = vi.fn<(url: string, options: RequestInit) => Promise<Response>>(async () =>
      Response.json({ choices: [{ message: { content: "test completion" } }] }),
    );
    vi.stubGlobal("fetch", upstream);

    expect((await POST(createInferenceRequest({ prompt: "hello" }))).status).toBe(401);
    expect((await POST(createInferenceRequest({ prompt: "hello" }, "wrong"))).status).toBe(401);
    expect(
      (await POST(createInferenceRequest({ prompt: "hello", maxTokens: 4097 }, accessKey))).status,
    ).toBe(400);
    expect(
      (await POST(createInferenceRequest({ prompt: "a".repeat(65_536) }, accessKey))).status,
    ).toBe(400);
    expect(upstream).not.toHaveBeenCalled();

    const body = { prompt: "hello", model: "caller/model", maxTokens: 512 };

    for (let index = 0; index < 8; index += 1) {
      expect((await POST(createInferenceRequest(body, accessKey))).status).toBe(200);
    }

    expect((await POST(createInferenceRequest(body, accessKey))).status).toBe(429);
    expect(upstream).toHaveBeenCalledTimes(8);
    expect(JSON.parse(String(upstream.mock.calls[0]?.[1].body))).toMatchObject({
      model: "configured/model",
      max_tokens: 512,
    });
  });
});
