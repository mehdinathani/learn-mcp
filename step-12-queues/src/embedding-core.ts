/**
 * The parts of embeddings that need no Cloudflare or database connection.
 *
 * The Worker, the `npm run embed` script and the tests all use this module, so
 * they agree on the model name, the vector length and the rule splitter. It
 * has no imports from `cloudflare:workers`, which lets Node run it directly.
 */

/** The model both passages and questions are embedded with. */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";

/** The model name stored beside vectors made by the deterministic test embedder. */
export const TEST_EMBEDDING_MODEL = "test-embedder-v1";

/** bge-m3 returns 1,024 numbers for every input. The database column is vector(1024). */
export const EMBEDDING_DIMENSIONS = 1024;

export const MAX_POLICY_DOCUMENT_CHARS = 20_000;
export const MAX_POLICY_RULES = 100;
export const MAX_POLICY_RULE_CHARS = 2_000;

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

export type EmbeddingResult = {
  /** The model that produced the vectors; stored with each passage or product. */
  model: string;
  vectors: number[][];
};

export type PolicyPassage = {
  line: number;
  content: string;
};

function vectorLength(value: unknown): string {
  return Array.isArray(value) ? String(value.length) : "not an array";
}

/** Throws unless a vector is exactly 1,024 finite numbers. */
export function assertEmbeddingVector(vector: unknown, label = "embedding"): number[] {
  if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError(
      `${label} must contain exactly ${EMBEDDING_DIMENSIONS} numbers; got ${vectorLength(vector)}.`,
    );
  }

  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new EmbeddingError(`${label} has a missing or non-finite number at index ${index}.`);
    }
  }

  return vector as number[];
}

/** Throws unless there is one valid vector for every text sent to the model. */
export function assertEmbeddings(
  vectors: unknown,
  expectedCount: number,
  label = "embedding",
): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new EmbeddingError(
      `${label} response must contain ${expectedCount} vector${expectedCount === 1 ? "" : "s"}; got ${
        Array.isArray(vectors) ? vectors.length : "not an array"
      }.`,
    );
  }

  return vectors.map((vector, index) =>
    assertEmbeddingVector(vector, `${label} vector ${index + 1}`),
  );
}

/**
 * Formats a vector for pgvector. The caller casts the parameter with `::vector`;
 * pg does not know pgvector's type on its own.
 */
export function embeddingToSql(vector: number[]): string {
  assertEmbeddingVector(vector);
  return `[${vector.map((value) => (Object.is(value, -0) ? "0" : String(value))).join(",")}]`;
}

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "could",
  "did", "do", "does", "for", "from", "had", "has", "have", "how", "i", "if", "in",
  "into", "is", "it", "its", "may", "me", "might", "more", "most", "must", "my", "no",
  "not", "of", "on", "or", "our", "ours", "should", "so", "some", "such", "than", "that",
  "the", "their", "theirs", "them", "then", "there", "these", "they", "this", "those",
  "to", "too", "up", "us", "was", "we", "were", "what", "when", "where", "which", "who",
  "why", "will", "with", "would", "you", "your", "yours",
]);

/** A small, deterministic stemmer: enough to match "discounts" with "discount". */
function simpleStem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && /(ses|xes|zes|ches|shes)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** 32-bit FNV-1a: deterministic in Node and the Workers runtime. */
function hash32(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function addFeature(vector: number[], feature: string, weight = 1): void {
  const hash = hash32(feature);
  const index = hash % EMBEDDING_DIMENSIONS;
  const sign = (hash32(`${feature}#sign`) & 1) === 0 ? 1 : -1;
  vector[index] = (vector[index] ?? 0) + sign * weight;
}

/**
 * The deterministic test embedder.
 *
 * It hashes words (and simple stems and word pairs) into 1,024 dimensions and
 * normalises the vector. It is not a language model: it only knows which words
 * two texts share, with no understanding of meaning. That is deliberate. It
 * runs with no network, no login and no cost, and returns the same vector for
 * the same text every time, so tests and CI measure whether retrieval and the
 * SQL are wired correctly rather than the quality of a real model.
 */
export function deterministicEmbedding(text: string): number[] {
  const normalized = String(text)
    .toLowerCase()
    .replace(/[\u2018\u2019']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const words = normalized.split(" ").filter((word) => word.length > 0 && !STOP_WORDS.has(word));
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);

  if (words.length === 0) {
    addFeature(vector, `empty:${normalized || "blank"}`);
  } else {
    for (const word of words) {
      const safe = word.slice(0, 64);
      addFeature(vector, `word:${safe}`);
      const stemmed = simpleStem(safe);
      if (stemmed !== safe) addFeature(vector, `stem:${stemmed}`);
    }
    for (let index = 0; index < words.length - 1; index += 1) {
      const first = words[index]!.slice(0, 64);
      const second = words[index + 1]!.slice(0, 64);
      addFeature(vector, `bigram:${first}:${second}`, 0.5);
    }
  }

  let norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(norm) || norm === 0) {
    addFeature(vector, `fallback:${normalized || "blank"}`);
    norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  }

  return vector.map((value) => value / norm);
}

/**
 * Splits a policy document into one passage per numbered rule.
 *
 * Every non-blank line must be a rule such as `1. Sales staff may give ...`.
 * Numbers must run 1, 2, 3, ... in order, so a citation's line number is the
 * rule's own number and a missing or repeated rule is caught before embedding.
 */
export function splitNumberedRules(text: string): PolicyPassage[] {
  if (typeof text !== "string") {
    throw new Error("Policy document must be text.");
  }

  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new Error("Policy document is empty. Write one numbered rule per line, for example '1. ...'.");
  }
  if (trimmed.length > MAX_POLICY_DOCUMENT_CHARS) {
    throw new Error(
      `Policy document is too large: ${trimmed.length.toLocaleString("en-US")} characters, ` +
        `maximum ${MAX_POLICY_DOCUMENT_CHARS.toLocaleString("en-US")}. Split it into separate documents.`,
    );
  }

  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const passages: PolicyPassage[] = [];
  let expectedLine = 1;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (line === "") continue;

    const match = /^(\d+)[.)]\s+(.+)$/.exec(line);
    if (!match) {
      throw new Error(
        `Line ${index + 1} is not a numbered rule. Start every rule with its number, ` +
          "for example '1. ...'. Remove headings and blank prose before saving.",
      );
    }

    const number = Number(match[1]);
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new Error(`Rule number on line ${index + 1} must be a positive whole number.`);
    }
    if (number !== expectedLine) {
      throw new Error(
        `Rule numbers must run 1, 2, 3, ... in order with no gaps or repeats: ` +
          `expected ${expectedLine}, found ${number} on line ${index + 1}.`,
      );
    }

    const content = match[2]!.trim();
    if (content.length === 0) {
      throw new Error(`Rule ${number} has no text.`);
    }
    if (content.length > MAX_POLICY_RULE_CHARS) {
      throw new Error(
        `Rule ${number} is too long: ${content.length.toLocaleString("en-US")} characters, ` +
          `maximum ${MAX_POLICY_RULE_CHARS.toLocaleString("en-US")}. Split it into shorter rules.`,
      );
    }
    if (passages.length >= MAX_POLICY_RULES) {
      throw new Error(
        `Policy document has too many rules: maximum ${MAX_POLICY_RULES}. Split it into separate documents.`,
      );
    }

    passages.push({ line: number, content });
    expectedLine += 1;
  }

  if (passages.length === 0) {
    throw new Error("Policy document contains no numbered rules.");
  }

  return passages;
}
