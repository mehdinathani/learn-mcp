/**
 * Compares search by meaning with search by words for the three product-code
 * style questions in `evals/product-codes.json`.
 *
 * Run it with:
 *
 *   npm run eval:product-codes
 *
 * The script embeds the chosen company's product descriptions inside a
 * transaction, runs the real `findProductsByDescription` query beside a
 * PostgreSQL full-text word query, prints both rankings, and rolls the
 * transaction back so the database is unchanged. Add hybrid search only if
 * these results show that words find a right product that meaning alone
 * misses; otherwise the extra query and merge logic earn nothing.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { embeddingToSql } from "../src/embedding-core.ts";
import { findProductsByDescription } from "../src/retrieval.ts";
import { configuredModel, embedTexts, modelConfig } from "./embedder.ts";

const { Client } = pg;

/** The stand-in company with the eight described sample products. */
const DEFAULT_ORG_ID = "00000000-0000-4000-8000-000000000001";

type ProductCodeQuestion = {
  id: string;
  query: string;
  expectedProduct: string;
};

function connectionString(url: string): string {
  return url.replace(/sslmode=(require|prefer|verify-ca)\b/g, "sslmode=verify-full");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loadQuestions(): ProductCodeQuestion[] {
  const path = resolve(process.cwd(), "evals", "product-codes.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read evals/product-codes.json: ${error instanceof Error ? error.message : "invalid JSON"}.`,
    );
  }

  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.questions)) {
    throw new Error("evals/product-codes.json must have version 1 and a questions array.");
  }
  if (parsed.questions.length !== 3) {
    throw new Error("evals/product-codes.json must contain exactly three questions.");
  }

  return parsed.questions.map((entry, index) => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      entry.id.trim() === "" ||
      typeof entry.query !== "string" ||
      entry.query.trim() === "" ||
      typeof entry.expectedProduct !== "string" ||
      entry.expectedProduct.trim() === ""
    ) {
      throw new Error(`Question ${index + 1} in evals/product-codes.json is incomplete.`);
    }
    return {
      id: entry.id,
      query: entry.query,
      expectedProduct: entry.expectedProduct,
    };
  });
}

type WordMatch = { product: string; rank: number };

async function wordSearch(
  client: InstanceType<typeof Client>,
  orgId: string,
  query: string,
): Promise<WordMatch[]> {
  const result = await client.query<WordMatch>(
    `select p.name as product,
            ts_rank(
              to_tsvector('simple', p.name || ' ' || coalesce(p.description, '')),
              websearch_to_tsquery('simple', $2)
            )::float8 as rank
       from public.products as p
      where p.org_id = $1
        and p.description is not null
        and to_tsvector('simple', p.name || ' ' || coalesce(p.description, ''))
            @@ websearch_to_tsquery('simple', $2)
      order by rank desc, p.name
      limit 5`,
    [orgId, query],
  );
  return result.rows;
}

async function main(): Promise<void> {
  const questions = loadQuestions();
  const config = modelConfig();
  const model = configuredModel(config);
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Run this through `npm run eval:product-codes`.",
    );
  }

  const orgId = process.env.PRODUCT_ORG_ID?.trim() || DEFAULT_ORG_ID;

  const client = new Client({
    connectionString: connectionString(url),
    connectionTimeoutMillis: 10_000,
  });
  client.on("error", (error) => console.error("database error:", error.message));
  await client.connect();

  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);

    const products = await client.query<{
      product_id: string;
      name: string;
      description: string;
    }>(
      `select product_id, name, description
         from public.products
        where org_id = $1
          and description is not null
        order by name`,
      [orgId],
    );

    if (products.rows.length === 0) {
      throw new Error(
        `Company ${orgId} has no described products. Set PRODUCT_ORG_ID to a company with ` +
          "described products (for example your seeded company) and run again.",
      );
    }

    // Embed descriptions inside this transaction so the real search query can
    // run against them; the rollback below leaves the stored rows untouched.
    const texts = [
      ...products.rows.map((product) => product.description),
      ...questions.map((question) => question.query),
    ];
    const { vectors } = await embedTexts(texts, config);

    for (const [index, product] of products.rows.entries()) {
      await client.query(
        `update public.products
            set description_embedding = $3::vector,
                description_embedding_model = $4
          where org_id = $1 and product_id = $2`,
        [orgId, product.product_id, embeddingToSql(vectors[index]!), model],
      );
    }

    console.log(`Company: ${orgId}`);
    console.log(`Embedder: ${model}`);
    console.log("");

    let meaningHits = 0;
    let wordHits = 0;
    let hybridWouldImprove = false;

    for (const [index, question] of questions.entries()) {
      const queryVector = vectors[products.rows.length + index]!;
      const meaning = await findProductsByDescription(
        client,
        orgId,
        model,
        queryVector,
        5,
      );
      const words = await wordSearch(client, orgId, question.query);

      const meaningRankIndex = meaning.products.findIndex(
        (match) => match.product === question.expectedProduct,
      );
      const meaningRank = meaningRankIndex === -1 ? null : meaningRankIndex + 1;
      const wordRankIndex = words.findIndex(
        (match) => match.product === question.expectedProduct,
      );
      const wordRank = wordRankIndex === -1 ? null : wordRankIndex + 1;

      if (meaningRank !== null) meaningHits += 1;
      if (wordRank !== null) wordHits += 1;
      if (meaningRank === null && wordRank !== null) hybridWouldImprove = true;

      console.log(`Query: ${question.query} (expected: ${question.expectedProduct})`);
      console.log(
        `  meaning: ${
          meaning.abstained
            ? "abstained"
            : meaning.products
                .map((match) => `${match.product} ${match.similarity.toFixed(3)}`)
                .join(", ") || "no matches"
        }`,
      );
      console.log(
        `  words:   ${
          words.length === 0
            ? "no matches"
            : words.map((match) => `${match.product} ${match.rank.toFixed(3)}`).join(", ")
        }`,
      );
      console.log(
        `  expected rank: meaning=${meaningRank ?? "miss"}, words=${wordRank ?? "miss"}`,
      );
      console.log("");
    }

    console.log(`Meaning found the expected product: ${meaningHits}/${questions.length}`);
    console.log(`Words found the expected product:   ${wordHits}/${questions.length}`);
    if (hybridWouldImprove) {
      console.log(
        "Words found a product meaning missed: add product-code questions to the measured " +
          "set and test hybrid search before keeping it.",
      );
    } else {
      console.log(
        "Hybrid search would not improve these three questions: meaning already finds each " +
          "product, so search by words is not added.",
      );
    }

    await client.query("rollback");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
