import { env } from "cloudflare:workers";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingError,
  TEST_EMBEDDING_MODEL,
  assertEmbeddingVector,
  assertEmbeddings,
  deterministicEmbedding,
  type EmbeddingResult,
} from "./embedding-core";

export { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, EmbeddingError, TEST_EMBEDDING_MODEL };
export type { EmbeddingResult };

export type EmbeddingsProvider = "workers-ai" | "test";

/**
 * Which embedder this Worker uses.
 *
 * `EMBEDDINGS_PROVIDER=test` selects the deterministic test embedder. Tests set
 * it in `vitest.config.ts`, so unit tests and CI need no network and no
 * Cloudflare login. Everything else, including the deployed Worker, uses
 * Workers AI (`@cf/baai/bge-m3`).
 */
export function embeddingsProvider(): EmbeddingsProvider {
  const value =
    typeof env.EMBEDDINGS_PROVIDER === "string"
      ? env.EMBEDDINGS_PROVIDER.trim().toLowerCase()
      : "";
  if (value === "test") return "test";
  if (value === "" || value === "workers-ai") return "workers-ai";
  throw new EmbeddingError(
    `Unknown EMBEDDINGS_PROVIDER "${value}". Use "workers-ai" or "test".`,
  );
}

/**
 * Embeds one or more texts with the same model every time.
 *
 * Every returned vector is checked here, at the edge: a model response with the
 * wrong shape or a missing number fails loudly instead of reaching a
 * `vector(1024)` column or a similarity query. Questions and passages must use
 * the same model because vectors from two models live in different coordinate
 * spaces: even if both have 1,024 numbers, their cosine similarity says nothing
 * about meaning. The model name is returned so it can be stored beside each
 * vector and checked again at search time.
 */
export async function embed(texts: string[]): Promise<EmbeddingResult> {
  if (!Array.isArray(texts) || texts.length === 0) {
    throw new EmbeddingError("embed() needs at least one text to embed.");
  }
  if (texts.some((text) => typeof text !== "string" || text.trim() === "")) {
    throw new EmbeddingError("embed() cannot embed an empty text.");
  }

  const provider = embeddingsProvider();

  if (provider === "test") {
    const vectors = texts.map((text) =>
      assertEmbeddingVector(deterministicEmbedding(text), "test embedder vector"),
    );
    return { model: TEST_EMBEDDING_MODEL, vectors };
  }

  if (!env.AI || typeof env.AI.run !== "function") {
    throw new EmbeddingError(
      "The AI binding is not available. Add it to cloudflare.config.ts or set " +
        "EMBEDDINGS_PROVIDER=test for a deterministic local run.",
    );
  }

  let response: unknown;
  try {
    response = await env.AI.run(EMBEDDING_MODEL, { text: texts });
  } catch (error) {
    // Log the error's name, not its message: a provider error can echo input.
    const name = error instanceof Error ? error.name : typeof error;
    console.error("Workers AI embedding failed:", name);
    throw new EmbeddingError(
      "Workers AI could not embed the text. Check the AI binding and try again shortly.",
    );
  }

  const data = (response as unknown as { data?: unknown } | null | undefined)?.data;
  const vectors = assertEmbeddings(
    data,
    texts.length,
    `Workers AI (${EMBEDDING_MODEL}) embedding`,
  );
  return { model: EMBEDDING_MODEL, vectors };
}

/** Embeds one question for a search tool. */
export async function embedQuery(question: string): Promise<{ model: string; vector: number[] }> {
  const result = await embed([question]);
  return { model: result.model, vector: result.vectors[0]! };
}
