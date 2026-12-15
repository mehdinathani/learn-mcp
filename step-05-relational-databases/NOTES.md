# Step 05 — Notes

**Live /mcp:** https://learn-mcp-step-05.mehdi-stockroom.workers.dev/mcp

**Status:** deployed and tested in Claude and ChatGPT. The flat spreadsheet, the 1NF → 2NF → 3NF migrations, the seed script and the three read-only tools all exist; `npm ci` is clean, `npm run typecheck` exits 0, `npm test` passes 8/8 (2 files) against real Neon, and the two test companies are deleted afterwards. Screenshots: `claude.png`, `claude01.png`, `chatgpt.png`. Step 08 milestone defence still to record.

## What I built

Stockroom's sales database on Neon Postgres, read over MCP. The KV notes are gone; what replaced them is the business data the rest of the bootcamp builds on.

- **Worker:** `learn-mcp-step-05`, `compatibilityDate` `2026-12-13`, still built with `cf` 1.0 and Cloudflare's Vite plugin.
- **Resources:** its own D1 `learn-mcp-step-05-auth` for sign-in data only (`ac89536c-875b-417f-862c-16e3ece3cefe`), and a Neon project `stockroom` with branches `production`, `step-05-dev` and `step-05` (the deploy branch, created from `step-05-dev`). No KV namespace is bound any more.
- **Driver:** `pg` 8.23 through `@types/pg`, one client per request, created and closed in `src/db.ts`. `DATABASE_URL` is a Worker secret and a `.dev.vars` line, never a file in git.
- **Migrations:** `db/migrations/0001`…`0005`, applied by `scripts/migrate.ts`. One transaction per file, a `schema_migrations` row with a SHA-256 checksum, and a hard error if an applied file is edited.
- **Seed:** `scripts/seed.ts` copies the demo company into any company id you pass, so a signed-in account sees data.
- **Tools:** `describe_schema`, `answer_business_question` (ten named questions, fixed parameterised SQL) and `compare_designs`, plus the step 4 admin tool `list_company_members`. Every tool is read-only; none accepts SQL.

### How to run, test, migrate and seed

```powershell
cd step-05-relational-databases
npm install
npm run dev        # cf dev, http://localhost:5173/mcp
npm run typecheck  # cf workers types && tsc --noEmit
npm test           # vitest run inside the Workers runtime, against Neon
npm run db:migrate # applies db/migrations/*.sql to the branch in .dev.vars
npm run db:seed -- --org <company-uuid>
```

**Finding the company id** the seed needs (it is created by step 4's sign-in, so it lives in D1, not in Neon):

```powershell
npx cf d1 query ac89536c-875b-417f-862c-16e3ece3cefe --sql "select id, name from organization"
```

Local `cf dev` writes to the local D1 (`.cloudflare/state`); the deployed Worker writes to the remote D1. They are different databases, so they hold different company ids — run the seed against the branch the Worker in front of you actually uses.

## Normalising the spreadsheet, one form at a time

The customer sent one sheet, one row per order line, with everything repeated: `order_id`, `order_date`, `customer_name`, `customer_email`, `customer_city`, `product_name`, `category`, `quantity`, `unit_price`. 0001 loads it into `staging.flat_sales` unchanged, plus a handful of rows the sender would rather we did not look at too closely.

**First normal form — one value per cell.** The rule: every cell holds a single value, and there are no repeating groups. What breaks it: `ORD-9003` has `"A4 paper ream, Ink cartridge black"` in `product_name`. Its `quantity` of 1 and `unit_price` of 850 describe two products at once, so neither can be trusted. 0002 splits it into two lines with a `line_no`, giving the composite key `(order_number, line_no)`. Now `staging.lines_1nf` holds 152 lines from 151 orders — and the sheet's own total was 2,400 short, because the ink it could not price was never counted. 1NF fixes the cell; it does not stop the customer's address being copied onto every line.

**Second normal form — every fact depends on the whole key.** The rule: in a table with a composite key, every non-key column depends on the whole key, not part of it. What breaks it: `product_name` and `category` depend on the product, and `customer_name`, `customer_email` and `customer_city` depend on the order. 0003 creates `customers`, `products`, `orders` and `order_items`, each carrying `org_id`, with the company in every primary key and every foreign key — `primary key (org_id, order_id)`, `foreign key (org_id, customer_id) references customers (org_id, customer_id)` — so no row can point at another company's row. Two anomalies are settled by the move: Rana Traders' two cities collapse to one (`Hyderabad`, the most recent order wins, because a customer row can hold one address and the older value was the error), and Metro Supplies survives deleting its only order, because the customer now exists on its own.

**Third normal form — no fact depends on another non-key column.** The rule: every non-key column depends only on the key. What breaks it: `products.category` is a category *name*, and a category's facts depend on the category, not on the product. 0004 creates `categories` and replaces the name with `(org_id, category_id)`. Renaming "Paper" now touches one row, and a half-finished rename can no longer leave two spellings of one category.

**The copy we keep on purpose.** `order_items.unit_price` looks like the same mistake — the price is also on `products.list_price`. It is not: it records what the customer actually paid. Changing the catalogue next month must not rewrite last month's invoices, so the sale keeps its own copy. That is the difference between a duplicated fact and a historical one.

**Checked on the dev branch, not asserted in prose:**

| Check | Result |
| --- | --- |
| Flat rows / orders / customers | 151 / 151 / 8 |
| Sheet date range | 2025-12-01 to 2026-11-28, all 12 months present, none in the future |
| Lines after 1NF | 152 |
| Customers after 2NF | 8, Rana Traders in one city (`Hyderabad`) |
| Metro Supplies after its order is deleted | still there |
| Categories / products / orders / order lines | 5 / 8 / 151 / 152 |
| Revenue, flat vs 3NF | 400,060 vs **402,460** — the 2,400 ink line |
| Dormant customer (`dormant_customers`) | Harbour Supplies, 166 days since its last order on 2 July, measured from today |
| Cross-company references | 0 |
| Constraints | 4 UNIQUE, 3 CHECK, 4 FOREIGN KEY |

### Entity-relationship diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        uuid org_id PK
        uuid customer_id PK
        text name
        text email
        text city
    }
    categories {
        uuid org_id PK
        uuid category_id PK
        text name
    }
    products {
        uuid org_id PK
        uuid product_id PK
        text name
        uuid category_id FK
        numeric list_price
    }
    orders {
        uuid org_id PK
        uuid order_id PK
        text order_number
        date ordered_on
        uuid customer_id FK
    }
    order_items {
        uuid org_id PK
        uuid order_id PK, FK
        integer line_no PK
        uuid product_id FK
        integer quantity
        numeric unit_price
    }
```

Every key and foreign key carries `org_id`, so the diagram is really one diagram per company. `UNIQUE (org_id, email)`, `UNIQUE (org_id, name)` on products and categories, and `UNIQUE (org_id, order_number)` are what make the copies in the seed joinable by name or number without ever colliding across companies.

## Session log

### 2026-12-15 — Deployed; Claude found a data bug; sample year rebuilt

- Done: deployed `learn-mcp-step-05` with `cf deploy --secrets-file .env.deploy` (three secrets, all hidden), applied `0001_auth.sql` to the remote D1, created the `step-05` branch from `step-05-dev`, and seeded the signed-in company (`mehdinathani@gmail.com`) with the sample data. Live checks: unsigned `POST /mcp` → `401` with `WWW-Authenticate`, discovery `200`, `/sign-in` `200`. Claude connected over OAuth and answered from the live database.
- Failed (exact error): the first live schema answer said "the schema output lists no foreign keys". `describe_schema` was printing only the primary key in its text part, so the model had to infer relationships from column names. Fixed by listing every constraint definition and redeployed.
- Failed (found by Claude, not by a test): monthly revenue stopped in May and every customer looked dormant. Migration 0001 spread the 144 generated orders one day apart, so a "year" of sales ended on 24 May. Fixed the date expression to cover all 360 days (`((order_no - 1) * 360) / 144`), dated Rana Traders' two moved rows at 28 and 30 December so the newest address still wins, and added Harbour Supplies (three orders, last in July) so the `dormant_customers` question has a real answer. Rebuilt both branches: dropped the demo tables, re-ran the five migrations, re-seeded.
- Failed again (found by Claude in the same review): the rebuilt sheet ended on 30 December, which is in the future, and `dormant_customers` measured quiet days against the newest order rather than today, so the tool and the calendar disagreed by two weeks. Moved the sample year to the twelve months already past (2025-12-01 to 2026-11-28), dated Rana Traders' moved rows 24 and 28 November, and changed the dormant question to use `current_date`. Rebuilt and re-seeded both branches a second time, and redeployed.
- Decided: the demo tables were rebuilt rather than patched with a sixth migration, because the step was not tagged or graded yet and 0001 is the file a reader learns from; a date-fix migration would have hidden the mistake instead of correcting it.
- Checked after the rebuild: 151 sheet rows across the twelve months to 28 November 2026, 152 lines after 1NF, 8 customers, Rana Traders in `Hyderabad`, Harbour Supplies dormant at 166 days from its last order on 2 July, flat revenue 400,060 vs 402,460 normalised (the 2,400 ink line). The sheet stops at the end of November on purpose: it is a snapshot, so December has no rows yet.
- Confirmed in Claude on the corrected data: monthly revenue Dec 2025 → Nov 2026, total 402,460, 151 orders, no future dates; Harbour Supplies the only dormant customer, 166 days from 2 July; top product Ink cartridge black; `compare_designs` 400,060 flat vs 402,460 normalised (+2,400 under Sitara Stationers); Rana Traders in one city (`Hyderabad`). ChatGPT's custom connector returned the same three data-integrity problems and the same comparison. Screenshots saved: `claude.png` (schema and keys with tool cards), `claude01.png` (monthly revenue and dormant customer), `chatgpt.png` (flat vs normalised comparison).
- Next session starts here: write the Reflection in the learner's own words, commit in GitHub Desktop, tag `step-05-done`, push, and submit the form.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-14 — The tools go live over MCP; the tests finally prove isolation

- Done: replaced the notes with `describe_schema` (reads `information_schema` and `pg_constraint`, so the answer cannot drift from the schema), `answer_business_question` (ten named questions in `src/sales.ts`, every statement starting with `where org_id = $1`), and `compare_designs` (same question against the flat sheet and the 3NF tables, plus the anomalies read out of the rows). Removed the `NOTES` binding, the four notes tools, the `note://{id}` resource and the `summarize_notes` prompt. Deleted 0005's need for a demo-only flat table: `staging.flat_sales` now has `org_id` too, because a tool reads it. Rewrote `test/server.test.ts` around two real companies in real Postgres. `npm ci`, typecheck 0, `npm test` 8/8.
- Failed (exact error): `AssertionError: expected [ 'public.categories', …(7) ] to deeply equal [ 'public.categories', …(5) ]` — `describe_schema` was listing `public.schema_migrations` and `staging.lines_1nf`, the runner's ledger and a migration intermediate. Fixed by excluding both in `src/schema.ts` with the reason in a comment. Earlier, three tests timed out at 5 s because they open real Neon connections; `vitest.config.ts` now sets `testTimeout: 30_000`.
- Also fixed: `database error: This socket has been closed.` printed on every close, because pg-cloudflare emits one last `error` while `end()` runs. The listener now ignores errors after the client starts closing, so a real mid-query drop still logs.
- Decided: no separate test branch. Neon Free allows 10 branches and steps 05–20 need 16, so the tests write two companies with random ids into `step-05-dev` and delete them in `afterAll`; the seeded demo company is the only data that stays.
- Next session starts here: commit in GitHub Desktop, then prompt 7 — apply the migrations to a fresh Neon branch, set `DATABASE_URL` with `cf workers secrets update`, deploy, and run the Claude and ChatGPT prompts.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-13 — Copy, migrations and the seed

- Done: copied step 04 per "Copying a step" (18 files, no `bad-example.ts`), renamed the Worker, package name and `SERVER_NAME` to `learn-mcp-step-05`, set `compatibilityDate` to `2026-12-13`, created its own D1 `learn-mcp-step-05-auth` and applied `migrations/0001_auth.sql` with `--local`. Wrote `scripts/migrate.ts` (transactional, checksummed) and `db/migrations/0001`–`0005`, then `scripts/seed.ts`. Verified the planted anomalies with SQL, and proved the seed is repeatable and refuses to double a company's revenue without `--reset`.
- Failed (exact error): `npx cf d1 create learn-mcp-step-05-auth` → `Unknown command: learn-mcp-step-05-auth`; the flag is `--name`. And `npx cf d1 query <id> "select …"` → `Unknown command: select …`; the SQL goes in `--sql`.
- Failed (exact error): `[7500] no such table: organization` when querying D1 — the remote database is empty because the migration had been applied `--local`. Expected, and it is why the company id has to be read from whichever D1 the Worker uses.
- Fixed / decided: the first `.dev.vars` secret was generated into a zeroed buffer, because PowerShell 5.1 has no `RandomNumberGenerator::Fill`; regenerated with `Create()`/`GetBytes()` and checked it was not the all-`A` value before use. Nothing was printed.
- Next session starts here: the tools (prompt 6).
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

## Done by hand or skipped

- Created the Neon project `stockroom` and its branches `production`, `step-05` and `step-05-dev`, and pasted the `step-05-dev` connection string into `.dev.vars` (never into a chat).
- Approved every `cf` command the agent ran; ran nothing by hand except that paste.
- Skipped the Neon MCP server and its API key: it would put the database password in a tool the model can call, and migrations belong in the repo.
- Skipped `src/bad-example.ts` when copying (dead code from step 02, referenced by nothing).
- Done by the learner: connected the live server in Claude and ChatGPT (OAuth sign-in with `mehdinathani@gmail.com`), saved the screenshots, approved every `cf` command, and will commit, tag and push in GitHub Desktop. Still to do: record the step 08 milestone defence later, and submit the form.

## Reflection

- **What I learned:** how to design a relational database with its tables normalized to third normal form, and how to expose it to a model through read-only MCP tools.
- **What was hard and how I got past it:** following how the migrations split the flat sheet into 1NF, 2NF and 3NF tables. I got past it by working through the four migration files one form at a time, using the walkthrough above and the checks that show what each step fixed (152 lines after 1NF, Rana Traders in one city after 2NF, the 2,400 ink line restored after 3NF).
- **What I will learn next on my own:** how to keep one company's data secure so it never shows up for another user.
