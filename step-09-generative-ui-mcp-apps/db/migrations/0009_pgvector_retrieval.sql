/**
 * Search by meaning: pgvector, policy passages, and product descriptions.
 *
 * Three decisions live here, so every tool inherits them.
 *
 * 1. The company and the vector are stored on the same row. A separate
 *    embeddings table would look tidier, but an approximate vector index
 *    filters only after it has picked its candidates, so a join could return
 *    fewer rows than asked for — and miss the one rule that answers the
 *    question (book lesson 19.13). Keeping `org_id` beside `embedding` lets
 *    the database filter to one company first.
 *
 * 2. Every key starts with `org_id`, including the foreign key. A passage
 *    cannot point at another company's document even if an id is guessed.
 *
 * 3. The same forced row-level security as the other business tables applies
 *    to the new tables. The connector gets only the four row rights, never
 *    TRUNCATE, and policies check both USING and WITH CHECK.
 *
 * The policy rows themselves are loaded by `npm run embed`, not by this
 * migration: embedding needs a network call to Workers AI. The product
 * descriptions are fixed sample text, so they belong in the migration.
 */

create extension if not exists vector;

create table public.policy_documents (
  org_id uuid not null,
  document_id uuid not null default gen_random_uuid(),
  document_key text not null,
  title text not null,
  updated_at timestamptz not null default now(),
  primary key (org_id, document_id),
  constraint policy_documents_key_unique unique (org_id, document_key),
  constraint policy_documents_key_not_blank check (length(trim(document_key)) > 0),
  constraint policy_documents_title_not_blank check (length(trim(title)) > 0)
);

create table public.policy_passages (
  org_id uuid not null,
  document_id uuid not null,
  line integer not null,
  content text not null,
  embedding vector(1024) not null,
  embedding_model text not null,
  primary key (org_id, document_id, line),
  constraint policy_passages_document_fk foreign key (org_id, document_id)
    references public.policy_documents (org_id, document_id) on delete cascade,
  constraint policy_passages_line_check check (line > 0),
  constraint policy_passages_content_not_blank check (length(trim(content)) > 0),
  constraint policy_passages_model_not_blank check (length(trim(embedding_model)) > 0)
);

-- Catalog descriptions: one plain sentence per sample product. New products may
-- leave this empty; only described products are searchable by meaning.
alter table public.products
  add column description text,
  add column description_embedding vector(1024),
  add column description_embedding_model text;

alter table public.products
  add constraint products_description_not_blank check (
    description is null or length(trim(description)) > 0
  ),
  add constraint products_description_embedding_model_check check (
    (description_embedding is null and description_embedding_model is null)
    or (description_embedding is not null and description_embedding_model is not null)
  );

update public.products as product
set description = case product.name
  when 'A4 paper ream' then
    'A 500-sheet ream of A4 copy paper for everyday printing and photocopying.'
  when 'Ink cartridge black' then
    'A black ink cartridge for office printers that prints crisp documents.'
  when 'Ballpoint pen box' then
    'A box of blue ballpoint pens for writing at a desk or on the road.'
  when 'Stapler heavy duty' then
    'A heavy-duty stapler that binds thick reports and stacks of paper.'
  when 'File folder pack' then
    'A pack of durable file folders for organising and storing paperwork.'
  when 'Whiteboard marker set' then
    'A set of dry-erase markers for writing on whiteboards in meetings.'
  when 'Shipping labels roll' then
    'A roll of self-adhesive shipping labels for parcels and mailing.'
  when 'Desk organiser' then
    'A desk organiser with compartments for keeping pens, notes and supplies tidy.'
end
where product.name in (
  'A4 paper ream',
  'Ink cartridge black',
  'Ballpoint pen box',
  'Stapler heavy duty',
  'File folder pack',
  'Whiteboard marker set',
  'Shipping labels roll',
  'Desk organiser'
);

comment on table public.policy_documents is
  'Per-company policy documents. document_key is the stable name a replacement uses.';
comment on table public.policy_passages is
  'One citable rule per row, with its embedding and model name. The company and vector share a row for filtered vector search.';
comment on column public.products.description is
  'Plain-language product description used for search by meaning.';
comment on column public.products.description_embedding is
  'Embedding of description, made by description_embedding_model.';

-- Migration 0007 removed the connector's default table grants, so each new
-- table is granted explicitly. TRUNCATE ignores row-level security and is
-- revoked from both the connector and the owner, as in 0007 and 0008.
grant select, insert, update, delete on
  public.policy_documents,
  public.policy_passages
to stockroom_connector;

revoke truncate on
  public.policy_documents,
  public.policy_passages
from stockroom_connector;

do $$
begin
  execute format(
    'revoke truncate on public.policy_documents, public.policy_passages from %I',
    current_user
  );
end
$$;

alter table public.policy_documents enable row level security;
alter table public.policy_documents force row level security;
alter table public.policy_passages enable row level security;
alter table public.policy_passages force row level security;

create policy tenant_isolation on public.policy_documents
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create policy tenant_isolation on public.policy_passages
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
