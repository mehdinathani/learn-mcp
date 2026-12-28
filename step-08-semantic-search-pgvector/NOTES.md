# Step 08 notes: Search by Meaning with pgvector: Answers That Cite or Abstain

Live server: LIVE — https://learn-mcp-step-08.mehdi-stockroom.workers.dev/mcp
Route: FDE Hackathon
Hours: in class 0 · at home 10 · total 10
Defence video: not recorded (skipped on hackathon route)

## What I built and how to run it

Step 7's multi-tenant server, now with search by meaning from each company's own
policies and product descriptions.

- **Database:** `db/migrations/0009_pgvector_retrieval.sql` enables pgvector,
  creates `policy_documents` and `policy_passages` (one numbered rule per row,
  `embedding vector(1024)`), adds `description` and `description_embedding` to
  `products`, and forces row-level security on the new tables. Every key starts
  with `org_id`. `0010_pgvector_hnsw_indexes.sql` adds HNSW indexes for
  `policy_passages.embedding` and `products.description_embedding`.
- **Embeddings:** `src/embeddings.ts` calls `@cf/baai/bge-m3` through the Worker's
  `AI` binding and checks every vector has 1,024 finite numbers. The
  deterministic test embedder (`src/embedding-core.ts`) is selected with
  `EMBEDDINGS_PROVIDER=test`; tests and CI use it so they make no Workers AI
  calls and need no Cloudflare login. Tests still connect to a Postgres
  database (Neon or a local pgvector Postgres).
- **Sample policies:** `scripts/policies.ts` has discounts, returns and credit
  terms for the shared company and the enterprise company, with a lower discount
  limit for the enterprise company. `scripts/embed.ts` splits each numbered rule
  into one passage and embeds the rules and described products for each company.
- **Tools:**
  - `search_sales_policy` (read-only): embeds the question, returns up to three
    cited passages for the signed-in company only, or `abstained: true` with a
    message telling the model to say the policies do not cover it.
  - `find_products` (read-only): searches product descriptions by meaning for
    the signed-in company, with a limit of 1 to 10.
  - `add_policy_document` (admin only): splits a new document into numbered
    rules, embeds them, and replaces the same document key for that company in
    one transaction. Members get a clear refusal; documents over the size limit
    get a clear error.
- **Retrieval eval:** `evals/retrieval.json` has 12 questions, six per company
  (five answerable and one off-topic). `npm run eval:retrieval` measures
  found-in-top-three and correct abstentions.
- **Question set for words vs. meaning:** `evals/product-codes.json` and
  `scripts/compare-product-search.ts` compare meaning search with Postgres
  full-text search for three product-code questions. Result recorded below.
- **CI:** `.github/workflows/step-08-retrieval.yml` (untracked) starts a
  throwaway pgvector Postgres, applies migrations, embeds with the test model,
  and runs the retrieval eval. Not committed or run in GitHub Actions yet.

### How to run and test

```powershell
cd step-08-semantic-search-pgvector
npm install
npm run typecheck          # cf workers types && tsc --noEmit
npm test                   # Vitest in the Workers runtime
npm run db:migrate         # applies db/migrations/*.sql using .dev.vars
npm run embed              # uses .env.embed; or set EMBEDDINGS_PROVIDER=test
npm run eval:retrieval     # real model; or EMBEDDINGS_PROVIDER=test
npm run eval:product-codes # words vs. meaning comparison
npm run build
npm run deploy
```

## Retrieval evaluation

- **Question set:** `evals/retrieval.json`: 12 questions, six shared and six
  enterprise; each company has five answerable questions and one off-topic
  abstention.
- **Real-model run:** `Embedder: @cf/baai/bge-m3 (workers-ai)`,
  `Threshold: 0.57`.
- **Found in the top three:** 10/10 answerable questions (minimum in JSON: 1).
- **Correct abstentions:** 2/2 off-topic questions (minimum in JSON: 1).
- **Threshold:** `0.57` for bge-m3, `0.18` for the deterministic test embedder.
  The code comment records that bge-m3 scored expected passages 0.672 to 0.829
  and off-topic questions up to 0.481; the test embedder scored expected
  passages 0.281 to 0.737 and off-topic questions up to 0.074.
- **CI status:** workflow file exists but is not committed, pushed or run yet.

### Words vs. meaning: product-code questions

Ran `npm run eval:product-codes` with `@cf/baai/bge-m3` and the stand-in
company that has all eight described sample products
(`00000000-0000-4000-8000-000000000001`). The script embeds product
descriptions inside one transaction and rolls back, so stored rows stay
unchanged.

| Question | Expected product | Meaning similarity / rank | Words rank |
| --- | --- | --- | --- |
| A4 paper ream | A4 paper ream | 0.754 / 1 | 1 |
| Ink cartridge black | Ink cartridge black | 0.754 / 1 | 1 |
| Shipping labels roll | Shipping labels roll | 0.782 / 1 | 1 |

- **Meaning search found the expected product:** 3/3.
- **Word search (Postgres full-text) found the expected product:** 3/3.
- **Decision:** do not add hybrid search. Meaning search already ranks the
  right product first on every question, so a word-search branch and merge
  logic would add code without improving this set. If product codes or SKUs
  are added later, add those questions to the measured set before deciding
  whether hybrid search helps.

## Index and cost evidence

- **EXPLAIN — policy search:** recorded from the step-08 shared Neon branch
  as `stockroom_connector` with `app.tenant_id` set to the shared company
  (`8402448f…`), using a stored `bge-m3` vector and the retrieval SQL from
  `src/retrieval.ts`. At 3 policy documents and 18 passages, the query plans
  `Limit -> Sort (top-N heapsort, 26 kB) -> Seq Scan on policy_passages`, with
  the document join by primary key/unique key:
  `cost=13.02..13.03 rows=3`, `actual time=0.177..0.178`, `Buffers: shared
  hit=88`, `Planning Time: 0.263 ms`, `Execution Time: 0.219 ms`. The sequential
  scan kept 8 rows and filtered out 15. With `enable_seqscan = off`, the
  planner switched to `Index Scan using policy_passages_pkey`, not the HNSW
  index, and still had to sort. So HNSW is not used at this size.
- **EXPLAIN - product search:** at the time of the EXPLAIN, both policy
  companies had no products in their step-08 databases, so the product query
  was checked on the stand-in demo company (`000…001`, 8 described products) with temporary
  `bge-m3` product embeddings inside a rolled-back transaction. The plan was
  `Limit -> Sort (quicksort, 27 kB) -> Seq Scan on products` plus a sequential
  scan of `categories`: `cost=2.81..2.81 rows=1`, `actual
  time=0.186..0.187`, `Buffers: shared hit=69`, `Planning Time: 0.421 ms`,
  `Execution Time: 0.247 ms`; products kept 8 rows and removed 15. With
  `enable_seqscan = off`, the planner used `products_name_unique` on `org_id`
  rather than the HNSW index. No vector index is chosen at this sample size.
- **When HNSW matters:** a few hundred kilobytes are cheaper to scan exactly
  than to search approximately. HNSW earns its place when a table holds
  thousands to millions of vectors, where scanning and sorting every row
  becomes the slow part; the two HNSW indexes are created in migration 0010
  for that point. Because the tables are shared across tenants, a large
  tenant's vectors can affect another tenant's recall and speed; row-level
  security still limits which rows each query can see.
- **Measured sizes at sample size (shared branch):** `policy_passages` total
  504 kB (heap 8 kB, indexes 280 kB, including the HNSW index at 264 kB;
  remaining TOAST/page overhead); `products` total 232 kB (heap 8 kB, indexes
  136 kB, including `products_description_embedding_hnsw` at 104 kB).
  Enterprise branch: `policy_passages` total 544 kB (HNSW 152 kB), `products`
  total 64 kB (HNSW 16 kB). These small numbers are dominated by empty/page
  overhead.
- **Storage estimate per 1,000 policy passages:** one `vector(1024)` value is
  1,024 × 4 bytes = 4,096 bytes. The sample rule text averages 84.3
  characters (about 84 bytes), plus the row header, UUIDs, line number, model
  name and alignment, so the table heap is roughly 4.3–4.5 KB per passage;
  1,000 passages are roughly 4.3–4.5 MB of heap. The HNSW index stores another
  copy of each vector plus graph links and metadata, so about 4.5–5 KB per
  passage is a planning estimate, roughly another 4.5–5 MB per 1,000
  passages. Total planning estimate: about 9–10 MB per 1,000 policy passages
  (excluding backups and WAL).
- **Workers AI cost estimate per 1,000 passages:** using the sample average
  of 84.3 characters and a rough 4 characters per input token gives about 21.1
  input tokens per passage, or about 21,100 tokens per 1,000 passages. The
  Cloudflare Workers AI pricing page checked on 2026-12-27 listed
  `@cf/baai/bge-m3` at `$0.012` per 1 million input tokens, or 1,075 neurons
  per 1 million input tokens, with 10,000 free neurons per day. That is about
  `$0.00025` per 1,000 passages (about 22.7 neurons, well inside the daily
  free allowance: roughly 440,000 passages/day at this text length). These
  are planning estimates, not a bill; the tokenizer count and future prices
  can differ.

## Local data and deployment setup note

- `.env.embed` contains a working Workers AI token (keys
  `WORKERS_AI_API_TOKEN` and `WORKERS_AI_ACCOUNT_ID`; values not recorded).
  `npm run embed` ran with `@cf/baai/bge-m3` and stored 18 policy passages for
  each company: shared company `8402448f-ef93-4241-b140-4756a4bbe874` and
  enterprise company `af9ad478-0b06-4016-8264-cdab099d4782`.
- The Step 08 Worker `learn-mcp-step-08` is deployed at
  `https://learn-mcp-step-08.mehdi-stockroom.workers.dev` with only these
  Worker secrets: `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`
  (`https://learn-mcp-step-08.mehdi-stockroom.workers.dev`). There is no
  `DATABASE_URL` secret on the Worker; it reaches Neon only through the
  `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE` bindings.
- Step 08's D1 auth database has the two companies used for the live server:
  shared company `8402448f-ef93-4241-b140-4756a4bbe874` (mehdinathani1 admin,
  mehdinathani2 member) and enterprise company
  `af9ad478-0b06-4016-8264-cdab099d4782` (mehdinathani2 admin). A stale copied
  JWKS key was removed from Step 08's D1 so the server generated its own key
  with Step 08's `BETTER_AUTH_SECRET`; a request to `/api/auth/jwks` created it.
- Both Step 08 Neon branches were seeded from the demo company: each now has
  8 customers, 5 categories, 8 products with descriptions, 151 orders and
  order lines. `npm run embed` with `@cf/baai/bge-m3` stored 3 policy documents
  (18 passages) and 8 product description embeddings for each company.
  `npm run eval:retrieval` passed 10/10 top-three and 2/2 abstentions.
- Live checks against the deployed Worker:
  - `POST /mcp` without a token returns HTTP 401 with
    `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-08.mehdi-stockroom.workers.dev/.well-known/oauth-protected-resource/mcp"`;
    the protected-resource document names
    `https://learn-mcp-step-08.mehdi-stockroom.workers.dev/api/auth` as the
    authorization server, whose metadata endpoint answers 200.
  - A valid signed access token for the shared company listed all 15 tools and
    searched policies: the standard-discount question cited `discounts` line 1
    (similarity 0.7915) and answered "up to 10%". The enterprise company's token
    answered "up to 5%" (similarity 0.7969) from its own policy, proving the
    dedicated Hyperdrive database and per-company embeddings are used.
  - Product search for "paper for everyday printing" returned `A4 paper ream`
    (0.742), `Ink cartridge black` (0.6515) and `File folder pack` (0.6155).
    An unrelated policy question abstained as designed.
  - A token for the shared user that claimed the enterprise company's org id
    was refused with HTTP 403 (`You are not a member of this company any more`).
  - `list_orders` on the enterprise token returned 151 orders / revenue 402460
    through `HYPERDRIVE_ENTERPRISE`; `get_company_settings` on the shared token
    returned its settings through `HYPERDRIVE`.
- `npm run typecheck` passes; `npm test` passes 9 files and 65 tests (latest
  final run under the work-checker: 50.94 s against a local
  `pgvector/pgvector:pg16` Postgres; an earlier full run against remote Neon
  passed in 393.54 s). Live Claude and ChatGPT client tests are still open
  below.

## Free-route notes (Quratulain Zero-Cost AI Workflow)

- All Step 08 services are on free plans: Cloudflare Workers/D1/Workers AI
  free allowance, Neon Free, GitHub Free. No paid API or paid tier is needed
  for this step.
- Workers AI `bge-m3` was used only for the real measured runs (`npm run
  embed`, `npm run eval:retrieval`, `npm run eval:product-codes`). `npm test`
  and the CI workflow use the deterministic test embedder, so repeated runs
  spend none of the daily 10,000-neuron Workers AI allowance.
- Done by hand / skipped: `.github/workflows/step-08-retrieval.yml` has not
  run on GitHub Actions yet because changes are not committed or pushed yet
  (learner does that in GitHub Desktop). For the final checker run, Docker
  Desktop was started and a local `pgvector/pgvector:pg16` container was used
  to apply the migrations, set the connector password and run the full test
  suite; `step-check.md` records that run. Confirm the workflow is green in
  GitHub Actions after the learner pushes.
- Milestone 2 (class 7) also asks for a second AI's review and the project
  defence video. The learner skipped the video on the hackathon route; the
  second AI's review remains a learner task.

## Tenant isolation

- `policy_documents` and `policy_passages` have `org_id` in every primary,
  unique and foreign key, and forced row-level security with `USING` and
  `WITH CHECK` on `current_setting('app.tenant_id', true)`.
- `src/retrieval.ts` also filters every query by `org_id` and
  `embedding_model`, so two embedding models are never compared and a missing
  RLS setting cannot leak rows.
- Tests in `test/tenant-isolation.test.ts` cover forced RLS, the cross-company
  data matrix, policy/product search isolation, and admin policy replacement
  without touching another company. Targeted reruns passed:
  `test/tenancy/cross-tenant.test.ts` 10/10 and `test/tenant-isolation.test.ts`
  15/15.

## Progress against Step 08 requirements

### Built and checked

- [x] Step 7 copied into `step-08-semantic-search-pgvector/` with step-08 Worker
  name and step-08 resources in `cloudflare.config.ts`.
- [x] Migration enables pgvector, creates policy tables and product description
  embeddings, forces RLS, and adds HNSW indexes (0009 and 0010).
- [x] Real Workers AI embedder and deterministic test embedder exist with
  1,024-dimension checks.
- [x] Sample sales policies for two companies, one passage per numbered rule,
  loaded by `npm run embed`.
- [x] `search_sales_policy`, `find_products` and admin-only
  `add_policy_document` implemented with input/output schemas, annotations and
  clear errors.
- [x] `evals/retrieval.json` exists; local real-model eval passed 10/10 top-three
  and 2/2 abstentions at threshold 0.57.
- [x] Tenant isolation migrations and search-isolation tests exist; targeted
  cross-tenant suite passed 10/10.
- [x] Typecheck and build passed (`npm run typecheck`, `npm run build`).
- [x] Private local files (`.dev.vars`, `.env.embed`, `.env.hyperdrive*`) are
  git-ignored; example files contain placeholders only.
- [x] Product-codes comparison run (`npm run eval:product-codes`): meaning and
  words both found the expected product 3/3; hybrid search was not added.
- [x] Index and cost evidence recorded above: `EXPLAIN` evidence, HNSW index
  explanation, and storage/Workers AI cost estimates per 1,000 passages.
- [x] Clean full test run: `npm test` passed 9 files and 65 tests (latest
  checker run 50.94 s against local pgvector Postgres; earlier remote Neon run
  393.54 s); `npm run typecheck` also passes.
- [ ] **CI workflow:** commit `.github/workflows/step-08-retrieval.yml` (outside
      the step folder), push to the fork, and confirm the workflow runs green
      with the test embedder. Local validation ran migrations and the full test
      suite against a `pgvector/pgvector:pg16` container; the GitHub Actions
      workflow itself has not been run yet.
- [x] **Deploy:** `learn-mcp-step-08` is deployed and the `/mcp` URL answers
      401 with resource metadata; shared and enterprise live tool calls were
      checked through both Hyperdrive bindings. See the deployment note above.
- [x] **Test in Claude (claude.ai or Claude Desktop):** shared-company evidence
      saved as `claude.png` (cited policy answer: discounts line 1, up to 10%)
      and `claude-2.png` (abstention on the coffee-machine question and product
      search returning the A4 paper ream). Enterprise rule difference is shown
      in ChatGPT (`chatgpt-3.png`).
- [x] **Test in ChatGPT (custom MCP server):** saved as `chatgpt.png` (shared
      company, up to 10%), `chatgpt-2.png` (abstention and A4 paper search) and
      `chatgpt-3.png` (enterprise company, up to 5%).
- [ ] **Project defence video (skipped on hackathon route):** not recorded;
      add a link to `Defence video:` above if recording one later.
- [x] **Fill in `Route` and `Hours`** at the top with your actual route and
      build hours (`Route: FDE Hackathon`; at home 10, total 10).
- [ ] **Practice questions (skipped on hackathon route):** not answered; replace
      the note under `## Practice` with the answer line if answering later.
- [x] **Reflection:** the three lines under `## Reflection` are written.
- [ ] **Git:** review all files, commit and push to your fork in GitHub Desktop,
      confirm the fork is synced with the bootcamp repo, and confirm no
      `.dev.vars`, `.env.*` secrets, `node_modules/`, `.cloudflare/` or build
      output is committed.
- [ ] **Tag:** tag `step-08-done` in GitHub Desktop and push origin.
- [ ] **Submit:** submit or update the bootcamp form with your fork URL, last
      step completed (Step 08) and live server URL.
- [ ] **Second AI review (milestone 2):** get a second AI's review of the
      finished Step 08 work (for example Codex or another free model, review
      only) and record what it found and what was changed.
- [ ] **Final check:** run the work-checker on Step 08 after the items above.

## My decisions

Implementation choices currently in the repo (review these and rewrite in your
own words if anything changes before the defence):

- Keep passages and embeddings in the same Neon Postgres database under forced
  row-level security, rather than adding a separate vector database.
- Store one numbered rule per passage and keep the rule number as `line`, so
  every answer can cite an exact document and line.
- Use the same `@cf/baai/bge-m3` model for passages and questions, and filter
  by `embedding_model` so vectors from different models cannot be compared.
- Filter by `org_id` in SQL as well as relying on row-level security.
- Use a deterministic test embedder for tests and CI, with a model-specific
  similarity threshold; use the real bge-m3 model for the measured eval.
- Replace a policy document's passages inside one transaction, so a failed
  update leaves the previous version intact.
- Add HNSW indexes in migration 0010 but document that at this sample size a
  sequential scan is expected; the index matters at much larger scale.

## Practice

Practice: skipped (hackathon route; practice questions are not graded)

## Reflection

- What I learned: I learned how to integrate pgvector using the Docker pgvector image.
- What was hard, and how I got past it: Managing Docker and npm tests ate too much time and tokens; I used a local pgvector Postgres container for the final test run.
- What I will learn next on my own: I guess the next thing to learn is how to make it global.
