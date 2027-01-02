/**
 * The tenant registry: which tier each company is on, and which Hyperdrive
 * binding the router should use for it.
 *
 * This table lives in D1 with the companies and memberships, not in a business
 * database, because the router has to know where a company's data lives before
 * it opens that database. A dedicated database must not have to hold a routing
 * row for every other company either.
 *
 * A missing row means the default: the shared tier on the shared Hyperdrive
 * binding. `attachPersonalCompany` writes that row when a company is created.
 */

create table "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null check ("tier" in ('shared', 'enterprise')),
  "database_binding" text not null,
  "createdAt" date not null,
  "updatedAt" date not null
);

create index "tenants_tier_idx" on "tenants" ("tier");
