import { timingSafeEqual } from "node:crypto";

import { z } from "zod";

import type { PlaygroundMessage } from "@/types/api";

type HuggingFaceChatChoice = {
  message?: {
    content?: string;
  };
};

type HuggingFaceChatResponse = {
  choices?: HuggingFaceChatChoice[];
  usage?: {
    completion_tokens?: number;
    total_tokens?: number;
  };
};

const completionSchema = z.object({
  prompt: z.string().trim().min(1).max(8_000),
  systemPrompt: z.string().max(16_000).optional(),
  temperature: z.number().min(0).max(1).default(0.4),
  maxTokens: z.number().int().min(1).max(4096).default(1024),
  topP: z.number().gt(0).max(1).default(0.9),
});

const maxRequestBytes = 64 * 1024;
const maxRequestsPerMinute = 10;
let windowExpiresAt = 0;
let requestsInWindow = 0;

async function readCompletionBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();

  if (!reader) {
    return undefined;
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytesRead = 0;
  let body = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        return JSON.parse(body + decoder.decode());
      }

      bytesRead += value.byteLength;

      if (bytesRead > maxRequestBytes) {
        return undefined;
      }

      body += decoder.decode(value, { stream: true });
    }
  } catch {
    return undefined;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function jsonError(message: string, status: number, code: string) {
  return Response.json(
    {
      data: null,
      error: {
        code,
        message,
      },
    },
    { status },
  );
}

function createAssistantMessage(
  content: string,
  tokenCount?: number,
  latencyMs?: number,
): PlaygroundMessage {
  return {
    id: `hf_message_${Date.now()}`,
    role: "assistant",
    content,
    createdAt: new Date().toISOString(),
    tokenCount: tokenCount ?? Math.max(1, Math.ceil(content.length / 4)),
    latencyMs,
  };
}

export async function POST(request: Request) {
  const token = process.env.HF_TOKEN;
  const accessKey = process.env.PLAYGROUND_ACCESS_KEY;

  if (!token || !accessKey || accessKey.length < 32 || accessKey === token) {
    return jsonError("Live inference is unavailable.", 503, "huggingface_not_configured");
  }

  const expected = Buffer.from(`Bearer ${accessKey}`);
  const supplied = Buffer.from(request.headers.get("Authorization") ?? "");

  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return jsonError("A valid playground access key is required.", 401, "unauthorized");
  }

  const startedAt = Date.now();

  if (startedAt >= windowExpiresAt) {
    windowExpiresAt = startedAt + 60_000;
    requestsInWindow = 0;
  }

  if (requestsInWindow >= maxRequestsPerMinute) {
    return jsonError("Playground request limit reached.", 429, "playground_rate_limited");
  }

  requestsInWindow += 1;

  const result = completionSchema.safeParse(await readCompletionBody(request));

  if (!result.success) {
    return jsonError("Invalid playground request.", 400, "invalid_playground_request");
  }

  const body = result.data;
  const model = process.env.HUGGINGFACE_MODEL ?? "Qwen/Qwen2.5-7B-Instruct-1M:fastest";
  const response = await fetch("https://router.huggingface.co/v1/chat/completions", {
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: model,
      messages: [
        {
          role: "system",
          content:
            body.systemPrompt || "You are an AI infrastructure copilot for platform engineers.",
        },
        {
          role: "user",
          content: body.prompt,
        },
      ],
      max_tokens: body.maxTokens,
      temperature: body.temperature,
      top_p: body.topP,
    }),
  }).catch(() => null);

  if (!response?.ok) {
    const status = response?.status === 429 ? 429 : 502;
    const code = response?.status === 429 ? "huggingface_rate_limited" : "huggingface_error";

    return jsonError("Hugging Face completion failed.", status, code);
  }

  const payload = (await response.json()) as HuggingFaceChatResponse;
  const content = payload.choices?.[0]?.message?.content?.trim();

  if (!content) {
    return jsonError("Hugging Face returned an empty response.", 502, "huggingface_empty_response");
  }

  return Response.json({
    data: {
      message: createAssistantMessage(
        content,
        payload.usage?.completion_tokens ?? payload.usage?.total_tokens,
        Date.now() - startedAt,
      ),
      model: model,
      provider: "huggingface",
    },
    meta: {
      generatedAt: new Date().toISOString(),
    },
    error: null,
  });
}
