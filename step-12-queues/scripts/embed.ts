/**
 * Embeds the two sample companies' sales policies and product descriptions.
 *
 * Run it with:
 *
 *   npm run embed
 *
 * The script reads the database owner URLs from `.dev.vars` (loaded by the npm
 * script) and the Workers AI token from `.env.embed` (also loaded by the npm
 * script, git-ignored). The token is named WORKERS_AI_API_TOKEN, not
 * CLOUDFLARE_API_TOKEN: `cf` reads CLOUDFLARE_API_TOKEN for its own deploys, and
 * a Workers AI token should not be picked up as the deploy credential.
 *
 * Set EMBEDDINGS_PROVIDER=test to use the deterministic test embedder instead:
 * no token, no network, and vectors stored under the test model name.
 *
 * One passage is one numbered rule, and the rule's own number is stored as its
 * line. Re-running replaces each document's passages in one transaction, so a
 * rule that was removed from the source text disappears from search too.
 */

import pg from "pg";
import {
  embeddingToSql,
  splitNumberedRules,
  type PolicyPassage,
} from "../src/embedding-core.ts";
import { configuredModel, embedTexts, modelConfig, type ModelConfig } from "./embedder.ts";
import { policyCompanies, type PolicyCompany } from "./policies.ts";

const { Client } = pg;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PreparedDocument = {
  key: string;
  title: string;
  passages: PolicyPassage[];
};

function connectionString(url: string): string {
  return url.replace(/sslmode=(require|prefer|verify-ca)\b/g, "sslmode=verify-full");
}

function prepareDocuments(company: PolicyCompany): PreparedDocument[] {
  const seen = new Set<string>();

  return company.documents.map((document) => {
    const key = document.key.trim();
    const title = document.title.trim();
    if (key === "") throw new Error(`${company.label} has a policy document with no key.`);
    if (title === "") throw new Error(`${company.label} has a policy document with no title.`);
    if (seen.has(key)) {
      throw new Error(`${company.label} has two policy documents with key "${key}".`);
    }
    seen.add(key);

    return { key, title, passages: splitNumberedRules(document.text) };
  });
}

async function embedCompany(
  company: PolicyCompany,
  url: string | undefined,
  config: ModelConfig,
  documents: PreparedDocument[],
): Promise<void> {
  if (!url) {
    const variable =
      company.database === "shared" ? "DATABASE_URL" : "ENTERPRISE_DATABASE_URL";
    throw new Error(
      `${variable} is not set. Add the ${company.database} owner connection string to ` +
        "`.dev.vars` (or the production env file) and run `npm run embed` again.",
    );
  }

  const client = new Client({
    connectionString: connectionString(url),
    connectionTimeoutMillis: 10_000,
  });
  client.on("error", (error) =>
    console.error(`[${company.database}] database error:`, error.message),
  );

  await client.connect();

  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [company.orgId]);

    // Only described products can be searched by meaning; the rest are skipped.
    const products = await client.query<{ product_id: string; description: string }>(
      `select product_id, description
         from products
        where org_id = $1 and description is not null
        order by product_id`,
      [company.orgId],
    );

    const passageJobs = documents.flatMap((document) =>
      document.passages.map((passage) => ({ document, passage })),
    );
    const texts = [
      ...passageJobs.map((job) => job.passage.content),
      ...products.rows.map((product) => product.description),
    ];

    const { model, vectors } =
      texts.length === 0
        ? { model: configuredModel(config), vectors: [] }
        : await embedTexts(texts, config);

    let cursor = 0;

    for (const document of documents) {
      const documentVectors = vectors.slice(cursor, cursor + document.passages.length);
      cursor += document.passages.length;

      const saved = await client.query<{ document_id: string }>(
        `insert into policy_documents (org_id, document_key, title, updated_at)
         values ($1, $2, $3, now())
         on conflict (org_id, document_key)
         do update set title = excluded.title, updated_at = now()
         returning document_id`,
        [company.orgId, document.key, document.title],
      );
      const documentId = saved.rows[0]!.document_id;

      // Replace the previous version: rules removed from the text must not
      // remain searchable.
      await client.query(
        "delete from policy_passages where org_id = $1 and document_id = $2",
        [company.orgId, documentId],
      );

      for (let index = 0; index < document.passages.length; index += 1) {
        const passage = document.passages[index]!;
        const vector = documentVectors[index]!;
        await client.query(
          `insert into policy_passages
             (org_id, document_id, line, content, embedding, embedding_model)
           values ($1, $2, $3, $4, $5::vector, $6)`,
          [company.orgId, documentId, passage.line, passage.content, embeddingToSql(vector), model],
        );
      }
    }

    for (let index = 0; index < products.rows.length; index += 1) {
      const product = products.rows[index]!;
      const vector = vectors[cursor + index]!;
      await client.query(
        `update products
            set description_embedding = $3::vector,
                description_embedding_model = $4
          where org_id = $1 and product_id = $2`,
        [company.orgId, product.product_id, embeddingToSql(vector), model],
      );
    }

    await client.query("commit");

    console.log(
      `${company.label} (${company.orgId}): ${documents.length} documents, ` +
        `${passageJobs.length} passages, ${products.rows.length} product descriptions ` +
        `embedded with ${model}.`,
    );
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const config = modelConfig();
  const companies = policyCompanies();

  for (const company of companies) {
    if (!UUID.test(company.orgId)) {
      throw new Error(`${company.label}: org id must be a UUID, not "${company.orgId}".`);
    }
  }

  const prepared = companies.map((company) => ({
    company,
    documents: prepareDocuments(company),
  }));

  const sharedUrl = process.env.DATABASE_URL;
  const enterpriseUrl = process.env.ENTERPRISE_DATABASE_URL;

  // Check every target before writing to any of them.
  if (!sharedUrl) throw new Error("DATABASE_URL is not set. Run this through `npm run embed`.");
  if (!enterpriseUrl) {
    throw new Error(
      "ENTERPRISE_DATABASE_URL is not set. Add the enterprise database's owner connection " +
        "string to `.dev.vars` and run `npm run embed` again.",
    );
  }

  for (const { company, documents } of prepared) {
    const url = company.database === "shared" ? sharedUrl : enterpriseUrl;
    await embedCompany(company, url, config, documents);
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
