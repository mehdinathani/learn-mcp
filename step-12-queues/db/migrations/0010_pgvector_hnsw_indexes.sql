/**
 * Approximate nearest-neighbour indexes for search by meaning.
 *
 * At step 8's size (18 policy passages per company, 8 described products) a
 * sequential scan of a few hundred kilobytes is accurate and cheap, and the
 * planner correctly chooses it. HNSW earns its place when a table grows to
 * thousands or millions of vectors and exact scanning and sorting every row
 * becomes the slow part. Without the index, every search sorts all of that
 * company's rows by cosine distance.
 *
 * The index is shared by all companies because the tables are shared, and
 * pgvector's documentation warns that one tenant's vectors can then affect
 * another tenant's recall and speed. Row-level security still decides which
 * rows a query may see, so isolation is never weakened. When a table grows,
 * consider partitioning policy_passages by org_id or giving large tenants a
 * dedicated database (which step 7's enterprise tier already does).
 *
 * Created without CONCURRENTLY because this migration runner runs each file
 * inside one transaction; on an existing large table in production, create
 * the index concurrently outside a transaction first.
 */

create index policy_passages_embedding_hnsw
  on public.policy_passages
  using hnsw (embedding vector_cosine_ops);

-- Only described products have an embedding, and NULL vectors are not indexed.
create index products_description_embedding_hnsw
  on public.products
  using hnsw (description_embedding vector_cosine_ops);
