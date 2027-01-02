/**
 * Measures policy retrieval against the fixed question set in
 * `evals/retrieval.json`.
 *
 * Run it with the real model (from `.env.embed`):
 *
 *   npm run eval:retrieval
 *
 * Or with the deterministic test embedder (no token, no network):
 *
 *   set EMBEDDINGS_PROVIDER=test   (PowerShell)
 *   npm run eval:retrieval
 *
 * Each answerable question passes when its expected document and line appear
 * in the top three passages returned by `searchPolicyPassages`. Each off-topic
 * question passes only when the search abstains. The script exits non-zero if
 * either rate falls below the minimums in the JSON file, so a regression stops
 * CI. The database must already hold passages embedded with the selected model
 * (`npm run embed`, run with the same EMBEDDINGS_PROVIDER).
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { embeddingToSql } from "../src/embedding-core.ts";
import {
  POLICY_RESULT_LIMIT,
  searchPolicyPassages,
  similarityThreshold,
  type PolicyCitation,
} from "../src/retrieval.ts";
import { configuredModel, embedTexts, modelConfig, selectedProvider } from "./embedder.ts";
import { policyCompanies, type PolicyCompany } from "./policies.ts";

const { Client } = pg;

type ExpectedSource = { document: string; line: number };

type EvalQuestion = {
  id: string;
  company: "shared" | "enterprise";
  question: string;
  expected: ExpectedSource | "abstain";
};

type EvalSpec = {
  version: number;
  description?: string;
  minimums: {
    foundInTopThree: number;
    correctAbstentions: number;
  };
  questions: EvalQuestion[];
};

type QuestionResult = {
  question: EvalQuestion;
  passed: boolean;
  abstained: boolean;
  foundRank: number | null;
  passages: PolicyCitation[];
  nearest: { document: string; line: number; similarity: number }[];
  threshold: number;
};

function connectionString(url: string): string {
  return url.replace(/sslmode=(require|prefer|verify-ca)\b/g, "sslmode=verify-full");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loadSpec(): EvalSpec {
  const path = resolve(process.cwd(), "evals", "retrieval.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read evals/retrieval.json: ${error instanceof Error ? error.message : "invalid JSON"}.`,
    );
  }

  if (!isRecord(parsed)) throw new Error("evals/retrieval.json must contain a JSON object.");
  if (parsed.version !== 1) throw new Error("evals/retrieval.json must have version 1.");

  const minimums = parsed.minimums;
  if (
    !isRecord(minimums) ||
    typeof minimums.foundInTopThree !== "number" ||
    typeof minimums.correctAbstentions !== "number" ||
    minimums.foundInTopThree < 0 ||
    minimums.foundInTopThree > 1 ||
    minimums.correctAbstentions < 0 ||
    minimums.correctAbstentions > 1
  ) {
    throw new Error(
      "evals/retrieval.json minimums must have foundInTopThree and correctAbstentions between 0 and 1.",
    );
  }

  if (!Array.isArray(parsed.questions) || parsed.questions.length !== 12) {
    throw new Error("evals/retrieval.json must contain exactly 12 questions.");
  }

  const ids = new Set<string>();
  const questions: EvalQuestion[] = parsed.questions.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`Question ${index + 1} must be an object.`);
    const { id, company, question, expected } = entry;
    if (typeof id !== "string" || id.trim() === "" || ids.has(id)) {
      throw new Error(`Question ${index + 1} needs a unique non-empty id.`);
    }
    ids.add(id);
    if (company !== "shared" && company !== "enterprise") {
      throw new Error(`Question ${id} has an unknown company "${String(company)}".`);
    }
    if (typeof question !== "string" || question.trim() === "") {
      throw new Error(`Question ${id} needs a non-empty question.`);
    }

    if (expected === "abstain") {
      return { id, company, question, expected };
    }
    if (
      !isRecord(expected) ||
      typeof expected.document !== "string" ||
      expected.document.trim() === "" ||
      typeof expected.line !== "number" ||
      !Number.isInteger(expected.line) ||
      expected.line < 1
    ) {
      throw new Error(
        `Question ${id} expected must be "abstain" or { document, line } with a positive whole line.`,
      );
    }
    return {
      id,
      company,
      question,
      expected: { document: expected.document, line: expected.line },
    };
  });

  for (const company of ["shared", "enterprise"] as const) {
    const own = questions.filter((entry) => entry.company === company);
    const answerable = own.filter((entry) => entry.expected !== "abstain");
    const offTopic = own.filter((entry) => entry.expected === "abstain");
    if (own.length !== 6 || answerable.length !== 5 || offTopic.length !== 1) {
      throw new Error(
        `evals/retrieval.json needs six questions for ${company}: five answerable and one abstain.`,
      );
    }
  }

  return {
    version: 1,
    description: typeof parsed.description === "string" ? parsed.description : undefined,
    minimums: {
      foundInTopThree: minimums.foundInTopThree,
      correctAbstentions: minimums.correctAbstentions,
    },
    questions,
  };
}

async function nearestPassages(
  client: InstanceType<typeof Client>,
  company: PolicyCompany,
  model: string,
  vector: number[],
): Promise<{ document: string; line: number; similarity: number }[]> {
  const result = await client.query<{
    document: string;
    line: number;
    similarity: number;
  }>(
    `select d.document_key as document,
            p.line,
            round((1 - (p.embedding <=> $3::vector))::numeric, 4)::float8 as similarity
       from public.policy_passages as p
       join public.policy_documents as d
         on d.org_id = p.org_id
        and d.document_id = p.document_id
      where p.org_id = $1
        and p.embedding_model = $2
      order by p.embedding <=> $3::vector, d.document_key, p.line
      limit $4`,
    [company.orgId, model, embeddingToSql(vector), POLICY_RESULT_LIMIT],
  );
  return result.rows;
}

async function evaluateCompany(
  client: InstanceType<typeof Client>,
  company: PolicyCompany,
  questions: EvalQuestion[],
  vectors: Map<string, number[]>,
  model: string,
  threshold: number,
): Promise<QuestionResult[]> {
  await client.query("begin");
  try {
    await client.query("select set_config('app.tenant_id', $1, true)", [company.orgId]);

    const results: QuestionResult[] = [];
    for (const question of questions) {
      const vector = vectors.get(question.id);
      if (!vector) throw new Error(`No embedding found for question ${question.id}.`);

      const search = await searchPolicyPassages(client, company.orgId, model, vector);
      const nearest = await nearestPassages(client, company, model, vector);

      let foundRank: number | null = null;
      let passed: boolean;
      if (question.expected === "abstain") {
        passed = search.abstained && search.passages.length === 0;
      } else {
        const index = search.passages.findIndex(
          (passage) =>
            passage.document === question.expected.document &&
            passage.line === question.expected.line,
        );
        foundRank = index === -1 ? null : index + 1;
        passed = foundRank !== null;
      }

      results.push({
        question,
        passed,
        abstained: search.abstained,
        foundRank,
        passages: search.passages,
        nearest,
        threshold,
      });
    }

    await client.query("commit");
    return results;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
}

function formatExpected(expected: ExpectedSource | "abstain"): string {
  return expected === "abstain" ? "abstain" : `${expected.document}:${expected.line}`;
}

function formatNearest(result: QuestionResult): string {
  if (result.nearest.length === 0) {
    return "no passages stored for this model";
  }
  return result.nearest
    .map((entry) => `${entry.document}:${entry.line} ${entry.similarity.toFixed(3)}`)
    .join(", ");
}

function formatActual(result: QuestionResult): string {
  if (result.abstained) return "abstained";
  if (result.passages.length === 0) return "no passages";
  return result.passages
    .map((passage) => `${passage.document}:${passage.line} ${passage.similarity.toFixed(3)}`)
    .join(", ");
}

function percentage(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

async function main(): Promise<void> {
  const spec = loadSpec();
  const config = modelConfig();
  const model = configuredModel(config);
  const threshold = similarityThreshold(model);
  const companies = new Map(policyCompanies().map((company) => [company.key, company]));

  // Embed every question once, in one batch, with the same model as the
  // passages. The Worker embeds one question per call; the vectors are equal.
  const embedded = await embedTexts(
    spec.questions.map((question) => question.question),
    config,
  );
  const vectors = new Map(
    spec.questions.map((question, index) => [question.id, embedded.vectors[index]!]),
  );

  const allResults: QuestionResult[] = [];

  for (const key of ["shared", "enterprise"] as const) {
    const company = companies.get(key);
    if (!company) throw new Error(`No policy company configured for "${key}".`);

    const url =
      company.database === "shared"
        ? process.env.DATABASE_URL
        : process.env.ENTERPRISE_DATABASE_URL;
    const variable =
      company.database === "shared" ? "DATABASE_URL" : "ENTERPRISE_DATABASE_URL";
    if (!url) {
      throw new Error(
        `${variable} is not set. Add it to .dev.vars (or the CI environment) and run ` +
          "`npm run eval:retrieval` again.",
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
      const companyQuestions = spec.questions.filter(
        (question) => question.company === company.key,
      );
      const results = await evaluateCompany(
        client,
        company,
        companyQuestions,
        vectors,
        model,
        threshold,
      );
      allResults.push(...results);
    } finally {
      await client.end().catch(() => {});
    }
  }

  console.log(`Embedder: ${model} (${selectedProvider()})`);
  console.log(`Threshold: ${threshold}`);
  console.log("");

  for (const result of allResults) {
    const label = result.passed ? "PASS" : "FAIL";
    const expected = formatExpected(result.question.expected);
    const outcome =
      result.question.expected === "abstain"
        ? result.abstained
          ? "correctly abstained"
          : `did not abstain (${formatActual(result)})`
        : result.foundRank === null
          ? `not in top ${POLICY_RESULT_LIMIT} (${formatActual(result)})`
          : `found at rank ${result.foundRank}`;
    console.log(
      `${label} [${result.question.company}] ${result.question.id}: expected ${expected}; ${outcome}`,
    );
    console.log(`     question: ${result.question.question}`);
    console.log(`     nearest:  ${formatNearest(result)}`);
  }

  const answerable = allResults.filter(
    (result) => result.question.expected !== "abstain",
  );
  const offTopic = allResults.filter(
    (result) => result.question.expected === "abstain",
  );

  const foundCount = answerable.filter((result) => result.passed).length;
  const abstentionCount = offTopic.filter((result) => result.passed).length;
  const foundRate = foundCount / answerable.length;
  const abstentionRate = abstentionCount / offTopic.length;

  console.log("");
  console.log(
    `found-in-top-three: ${foundCount}/${answerable.length} (${percentage(foundRate)}), ` +
      `minimum ${percentage(spec.minimums.foundInTopThree)}`,
  );
  console.log(
    `correct abstentions: ${abstentionCount}/${offTopic.length} (${percentage(abstentionRate)}), ` +
      `minimum ${percentage(spec.minimums.correctAbstentions)}`,
  );

  if (
    foundRate < spec.minimums.foundInTopThree ||
    abstentionRate < spec.minimums.correctAbstentions
  ) {
    console.error("");
    console.error(
      "Retrieval eval failed: at least one rate dropped below the minimum in evals/retrieval.json.",
    );
    process.exitCode = 1;
  } else {
    console.log("");
    console.log("Retrieval eval passed.");
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
