import type { PgClient } from "./db";
import { embeddingToSql, type PolicyPassage } from "./embedding-core";

/**
 * Stores one company's policy document and replaces any earlier version.
 *
 * The caller wraps this in `forTenant`, so the document update, the delete of
 * old passages and every new passage insert happen in one transaction. If any
 * step fails, the previous version stays intact. `orgId` always comes from the
 * verified token; the document key is the only name the admin chooses.
 */

export type ReplacePolicyDocumentInput = {
  documentKey: string;
  title: string;
  passages: PolicyPassage[];
  vectors: number[][];
  model: string;
};

export type StoredPolicyDocument = {
  documentKey: string;
  title: string;
  lineCount: number;
  model: string;
  replaced: boolean;
};

export async function replacePolicyDocument(
  db: PgClient,
  orgId: string,
  input: ReplacePolicyDocumentInput,
): Promise<StoredPolicyDocument> {
  const { documentKey, title, passages, vectors, model } = input;

  if (typeof orgId !== "string" || orgId.trim() === "") {
    throw new Error("replacePolicyDocument needs a company.");
  }
  if (passages.length === 0) {
    throw new Error("A policy document needs at least one numbered rule.");
  }
  if (passages.length !== vectors.length) {
    throw new Error("Every policy rule needs exactly one embedding vector.");
  }

  const existing = await db.query<{ document_id: string }>(
    `select document_id
       from public.policy_documents
      where org_id = $1
        and document_key = $2`,
    [orgId, documentKey],
  );
  const replaced = existing.rows.length > 0;

  const saved = await db.query<{ document_id: string }>(
    `insert into public.policy_documents (org_id, document_key, title)
     values ($1, $2, $3)
     on conflict (org_id, document_key)
     do update set title = excluded.title, updated_at = now()
     returning document_id`,
    [orgId, documentKey, title],
  );
  const documentId = saved.rows[0]!.document_id;

  // Delete the previous version's passages, then insert the new set. Both run
  // in the transaction opened by `forTenant`.
  await db.query(
    `delete from public.policy_passages
      where org_id = $1
        and document_id = $2`,
    [orgId, documentId],
  );

  for (const [index, passage] of passages.entries()) {
    const vector = vectors[index]!;
    await db.query(
      `insert into public.policy_passages
         (org_id, document_id, line, content, embedding, embedding_model)
       values ($1, $2, $3, $4, $5::vector, $6)`,
      [orgId, documentId, passage.line, passage.content, embeddingToSql(vector), model],
    );
  }

  return {
    documentKey,
    title,
    lineCount: passages.length,
    model,
    replaced,
  };
}
