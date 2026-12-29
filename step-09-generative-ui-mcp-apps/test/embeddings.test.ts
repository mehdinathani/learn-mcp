import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { embed, embeddingsProvider, EMBEDDING_DIMENSIONS, TEST_EMBEDDING_MODEL } from "../src/embeddings";
import {
  assertEmbeddingVector,
  assertEmbeddings,
  deterministicEmbedding,
  embeddingToSql,
  splitNumberedRules,
} from "../src/embedding-core";

function cosineSimilarity(left: number[], right: number[]): number {
  return left.reduce((sum, value, index) => sum + value * (right[index] ?? 0), 0);
}

describe("embedding provider", () => {
  it("selects the deterministic test embedder in the test runtime", async () => {
    expect(env.EMBEDDINGS_PROVIDER).toBe("test");
    expect(embeddingsProvider()).toBe("test");

    const result = await embed(["What is the discount limit for a new customer?"]);
    expect(result.model).toBe(TEST_EMBEDDING_MODEL);
    expect(result.vectors).toHaveLength(1);
    expect(result.vectors[0]).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(result.vectors[0]!.every((value) => Number.isFinite(value))).toBe(true);
  });

  it("fails loudly when a vector is not 1,024 finite numbers", () => {
    expect(() => assertEmbeddingVector(new Array(1024).fill(0.01))).not.toThrow();
    expect(() => assertEmbeddingVector(new Array(1023).fill(0.01))).toThrow(/1024/);
    expect(() => assertEmbeddingVector([...new Array(1023).fill(0.01), Number.NaN])).toThrow(
      /finite/,
    );
    expect(() => assertEmbeddingVector("not a vector")).toThrow(/1024/);
    expect(() => assertEmbeddings([new Array(1024).fill(0)], 2)).toThrow(/2 vectors/);
  });

  it("gives the same vector for the same text and a closer vector for related words", () => {
    const first = deterministicEmbedding("discount limit for a new customer");
    const second = deterministicEmbedding("discount limit for a new customer");
    const related = deterministicEmbedding("the discount limit for a customer is 10 percent");
    const unrelated = deterministicEmbedding("how do I reset the coffee machine");

    expect(first).toEqual(second);
    expect(first).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(cosineSimilarity(first, related)).toBeGreaterThan(0.45);
    expect(cosineSimilarity(first, unrelated)).toBeLessThan(0.1);
    expect(Math.abs(cosineSimilarity(first, first) - 1)).toBeLessThan(1e-9);
  });

  it("formats a checked vector for pgvector", () => {
    const text = embeddingToSql(new Array(1024).fill(0.25));
    expect(text.startsWith("[")).toBe(true);
    expect(text.split(",")).toHaveLength(1024);
    expect(() => embeddingToSql([1, 2, 3])).toThrow(/1024/);
  });
});

describe("numbered policy rules", () => {
  it("splits one passage per numbered rule and keeps the rule number as its line", () => {
    const passages = splitNumberedRules(`
1. Sales staff may give up to 10% without approval.
2. A discount above 10% needs the manager's approval.

3. Discounts never apply to shipping.
`);
    expect(passages).toEqual([
      { line: 1, content: "Sales staff may give up to 10% without approval." },
      { line: 2, content: "A discount above 10% needs the manager's approval." },
      { line: 3, content: "Discounts never apply to shipping." },
    ]);
  });

  it("rejects text that is not numbered in order", () => {
    expect(() => splitNumberedRules("1. One rule\nA heading without a number")).toThrow(
      /not a numbered rule/,
    );
    expect(() => splitNumberedRules("1. One rule\n3. A skipped rule")).toThrow(
      /expected 2, found 3/,
    );
    expect(() => splitNumberedRules("1. One rule\n1. A repeated rule")).toThrow(
      /expected 2, found 1/,
    );
    expect(() => splitNumberedRules("   ")).toThrow(/empty/);
  });

  it("rejects a document that is too large", () => {
    const huge = `1. ${"x".repeat(20_001)}`;
    expect(() => splitNumberedRules(huge)).toThrow(/too large/);
  });
});
