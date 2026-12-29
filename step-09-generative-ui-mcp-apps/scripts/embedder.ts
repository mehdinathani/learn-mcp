/**
 * Embedding for the scripts that run outside the Worker (`npm run embed` and
 * `npm run eval:retrieval`).
 *
 * The Worker calls Workers AI through its `AI` binding. Scripts run in Node, so
 * they call the same model through the REST API with a Workers AI API token
 * from `.env.embed`, or use the deterministic test embedder when
 * `EMBEDDINGS_PROVIDER=test`. Both paths produce vectors under the same model
 * name, so the eval measures the same coordinate space the tools use.
 */

import {
  EMBEDDING_MODEL,
  TEST_EMBEDDING_MODEL,
  assertEmbeddings,
  deterministicEmbedding,
  type EmbeddingResult,
} from "../src/embedding-core.ts";

const BATCH_SIZE = 32;

export type Provider = "workers-ai" | "test";

export type ModelConfig =
  | { provider: "test" }
  | { provider: "workers-ai"; token: string; accountId: string };

export function selectedProvider(): Provider {
  const value = (process.env.EMBEDDINGS_PROVIDER ?? "workers-ai").trim().toLowerCase();
  if (value === "" || value === "workers-ai") return "workers-ai";
  if (value === "test") return "test";
  throw new Error(
    `Unknown EMBEDDINGS_PROVIDER "${value}". Use "workers-ai" or "test".`,
  );
}

export function modelConfig(): ModelConfig {
  const provider = selectedProvider();
  if (provider === "test") return { provider };

  const token = process.env.WORKERS_AI_API_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "WORKERS_AI_API_TOKEN is not set. Create a Workers AI API token and put it in " +
        "`.env.embed` as WORKERS_AI_API_TOKEN. Do not use CLOUDFLARE_API_TOKEN: `cf` reads " +
        "that name for deploys. For a local run with no token, set EMBEDDINGS_PROVIDER=test.",
    );
  }

  const accountId = (
    process.env.WORKERS_AI_ACCOUNT_ID ??
    process.env.CLOUDFLARE_ACCOUNT_ID ??
    ""
  ).trim();
  if (!accountId) {
    throw new Error(
      "WORKERS_AI_ACCOUNT_ID is not set. Copy your Cloudflare account id into `.env.embed`.",
    );
  }

  return { provider, token, accountId };
}

export function configuredModel(config: ModelConfig): string {
  return config.provider === "test" ? TEST_EMBEDDING_MODEL : EMBEDDING_MODEL;
}

async function embedWithWorkersAi(
  texts: string[],
  token: string,
  accountId: string,
): Promise<number[][]> {
  const url =
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}` +
    `/ai/run/${EMBEDDING_MODEL}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: texts }),
    });
  } catch (error) {
    throw new Error(
      `Could not reach Workers AI: ${error instanceof Error ? error.name : "network error"}.`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`Workers AI returned HTTP ${response.status} without a JSON body.`);
  }

  const envelope = body as {
    success?: boolean;
    errors?: { message?: string }[];
    result?: { data?: unknown };
    data?: unknown;
  };

  if (!response.ok || envelope.success === false) {
    const details = Array.isArray(envelope.errors)
      ? envelope.errors
          .map((entry) => entry?.message)
          .filter((message): message is string => typeof message === "string")
          .slice(0, 2)
          .join("; ")
      : "";
    throw new Error(
      `Workers AI failed (HTTP ${response.status})${details ? `: ${details}` : "."}`,
    );
  }

  const data = envelope.result?.data ?? envelope.data;
  return assertEmbeddings(data, texts.length, `Workers AI (${EMBEDDING_MODEL}) embedding`);
}

export async function embedTexts(
  texts: string[],
  config: ModelConfig,
): Promise<EmbeddingResult> {
  const model = configuredModel(config);
  const vectors: number[][] = [];

  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE);
    if (config.provider === "test") {
      vectors.push(
        ...assertEmbeddings(
          batch.map((text) => deterministicEmbedding(text)),
          batch.length,
          "test embedder",
        ),
      );
    } else {
      vectors.push(...(await embedWithWorkersAi(batch, config.token, config.accountId)));
    }
  }

  return { model, vectors };
}
