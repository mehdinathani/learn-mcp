import type { PgClient } from "./db";
import { TEST_EMBEDDING_MODEL, embeddingToSql } from "./embedding-core.ts";

/**
 * Search by meaning, inside the signed-in company's own data.
 *
 * Every query here starts with `org_id = $1` and compares against rows made by
 * the same embedding model as the question. Those two conditions are not
 * optional:
 *
 * - `org_id = $1` is written in the SQL, not left to row-level security alone.
 *   RLS is the safety net; the tenant router sets the company per transaction.
 * - `embedding_model = $2` keeps vectors from different models apart. Two
 *   models can both return 1,024 numbers and still live in different
 *   coordinate spaces, so a similarity between them would be meaningless.
 *
 * A similarity threshold turns "nearest" into "close enough". When nothing
 * passes it, the search returns no rows and says so, rather than handing the
 * model the nearest wrong rule.
 */

export const POLICY_RESULT_LIMIT = 3;
export const DEFAULT_PRODUCT_LIMIT = 5;
export const MAX_PRODUCT_LIMIT = 10;

/**
 * Minimum cosine similarity (1 - cosine distance) for a match.
 *
 * Similarities are not comparable across models: bge-m3 places unrelated text
 * around 0.35 to 0.5 and on-topic policy questions above 0.65, while the
 * deterministic test embedder uses a much lower, word-overlap scale. These
 * values were tuned on the retrieval question set in `evals/retrieval.json`:
 * bge-m3 scored the expected passages 0.672 to 0.829 and off-topic questions
 * up to 0.481, so 0.57 sits near the middle of the gap; the test embedder
 * scored expected passages 0.281 to 0.737 and off-topic questions up to
 * 0.074, so 0.18 sits near the middle of its gap. Re-run `npm run
 * eval:retrieval` when changing the set or either model, and update these
 * thresholds and the JSON together.
 */
export const WORKERS_AI_SIMILARITY_THRESHOLD = 0.57;
export const TEST_SIMILARITY_THRESHOLD = 0.18;

export function similarityThreshold(model: string): number {
  return model === TEST_EMBEDDING_MODEL
    ? TEST_SIMILARITY_THRESHOLD
    : WORKERS_AI_SIMILARITY_THRESHOLD;
}

export type PolicyCitation = {
  /** The document's stable key, such as `discounts`. */
  document: string;
  title: string;
  /** The numbered rule in the document, quoted as the citation's line. */
  line: number;
  content: string;
  similarity: number;
};

export type PolicySearchResult = {
  abstained: boolean;
  passages: PolicyCitation[];
  message: string;
};

const POLICY_ABSTAIN_MESSAGE =
  "No policy passage in this company's policies is close enough to the question. " +
  "Tell the user plainly that the company's policies do not cover this question; do not guess, " +
  "and do not answer from general knowledge.";

const POLICY_FOUND_MESSAGE =
  "Cite each rule you use by its document and line, for example discounts line 3. " +
  "Only state what these passages say.";

type PolicyPassageRow = {
  document: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
};

/**
 * Finds the three nearest policy passages for one company, or abstains when
 * the nearest one is below the model's threshold.
 *
 * The caller embeds the question first, then runs this inside `forTenant`, so
 * the company comes from the verified token and the transaction's
 * `app.tenant_id` matches `orgId`.
 */
export async function searchPolicyPassages(
  db: PgClient,
  orgId: string,
  model: string,
  questionVector: number[],
): Promise<PolicySearchResult> {
  const vector = embeddingToSql(questionVector);
  const threshold = similarityThreshold(model);

  const result = await db.query<PolicyPassageRow>(
    `select d.document_key as document,
            d.title,
            p.line,
            p.content,
            round((1 - (p.embedding <=> $3::vector))::numeric, 4)::float8 as similarity
       from public.policy_passages as p
       join public.policy_documents as d
         on d.org_id = p.org_id
        and d.document_id = p.document_id
      where p.org_id = $1
        and p.embedding_model = $2
        and (1 - (p.embedding <=> $3::vector)) >= $4
      order by p.embedding <=> $3::vector, d.document_key, p.line
      limit $5`,
    [orgId, model, vector, threshold, POLICY_RESULT_LIMIT],
  );

  const passages = result.rows.map((row) => ({
    document: row.document,
    title: row.title,
    line: row.line,
    content: row.content,
    similarity: row.similarity,
  }));

  if (passages.length === 0) {
    return { abstained: true, passages: [], message: POLICY_ABSTAIN_MESSAGE };
  }

  return { abstained: false, passages, message: POLICY_FOUND_MESSAGE };
}

export type ProductMatch = {
  product: string;
  category: string;
  listPrice: number;
  description: string;
  similarity: number;
};

export type ProductSearchResult = {
  abstained: boolean;
  products: ProductMatch[];
  message: string;
};

const PRODUCT_ABSTAIN_MESSAGE =
  "No product description in this company's catalogue is close enough to the query. " +
  "Tell the user plainly that no matching product was found; do not invent a product.";

const PRODUCT_FOUND_MESSAGE =
  "Mention each product's name and the description you used. Do not claim features the " +
  "description does not state.";

type ProductRow = {
  product: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
};

/**
 * Searches this company's product descriptions by meaning. Products without a
 * description or an embedding made by the current model are skipped, so a
 * half-loaded catalogue abstains honestly instead of returning noise.
 */
export async function findProductsByDescription(
  db: PgClient,
  orgId: string,
  model: string,
  queryVector: number[],
  limit: number,
): Promise<ProductSearchResult> {
  const vector = embeddingToSql(queryVector);
  const threshold = similarityThreshold(model);

  const result = await db.query<ProductRow>(
    `select p.name as product,
            c.name as category,
            p.list_price::float8 as list_price,
            p.description,
            round((1 - (p.description_embedding <=> $3::vector))::numeric, 4)::float8 as similarity
       from public.products as p
       join public.categories as c
         on c.org_id = p.org_id
        and c.category_id = p.category_id
      where p.org_id = $1
        and p.description is not null
        and p.description_embedding is not null
        and p.description_embedding_model = $2
        and (1 - (p.description_embedding <=> $3::vector)) >= $4
      order by p.description_embedding <=> $3::vector, p.name
      limit $5`,
    [orgId, model, vector, threshold, limit],
  );

  const products = result.rows.map((row) => ({
    product: row.product,
    category: row.category,
    listPrice: row.list_price,
    description: row.description,
    similarity: row.similarity,
  }));

  if (products.length === 0) {
    return { abstained: true, products: [], message: PRODUCT_ABSTAIN_MESSAGE };
  }

  return { abstained: false, products, message: PRODUCT_FOUND_MESSAGE };
}
