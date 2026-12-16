import type { PgClient } from "./db";

/**
 * Reads the design out of the database instead of describing it in prose.
 *
 * This is why `describe_schema` cannot drift from reality: the tool asks
 * Postgres for its own catalogue. If a migration adds a column or a key, the
 * answer changes with it, and no one has to remember to update a description.
 *
 * Metadata is not tenant data: every company has the same tables. What differs
 * is the rows, and this tool returns none.
 */

export type SchemaColumn = {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
};

export type SchemaConstraint = {
  kind: "primary key" | "unique" | "foreign key" | "check";
  definition: string;
};

export type SchemaTable = {
  schema: string;
  table: string;
  columns: SchemaColumn[];
  constraints: SchemaConstraint[];
};

const KINDS: Record<string, SchemaConstraint["kind"]> = {
  p: "primary key",
  u: "unique",
  f: "foreign key",
  c: "check",
};

/**
 * Two tables exist in the database but are not part of the design a person
 * should reason about, so they stay out of the answer:
 * - `schema_migrations` is the migration runner's own bookkeeping;
 * - `staging.lines_1nf` only holds the data between migrations 0002 and 0004.
 * Describing them would cost context and explain nothing.
 */
const IGNORED_TABLES = new Set(["public.schema_migrations", "staging.lines_1nf"]);

export async function describeSchema(db: PgClient): Promise<SchemaTable[]> {
  const columns = await db.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: "YES" | "NO";
    column_default: string | null;
  }>(
    `select table_schema, table_name, column_name, data_type, is_nullable, column_default
     from information_schema.columns
     where table_schema in ('public', 'staging')
     order by table_schema desc, table_name, ordinal_position`,
  );

  const constraints = await db.query<{
    table_schema: string;
    table_name: string;
    contype: string;
    definition: string;
  }>(
    `select n.nspname as table_schema,
            rel.relname as table_name,
            con.contype::text as contype,
            pg_get_constraintdef(con.oid) as definition
     from pg_constraint as con
     join pg_class as rel on rel.oid = con.conrelid
     join pg_namespace as n on n.oid = rel.relnamespace
     where n.nspname in ('public', 'staging')
       and con.contype in ('p', 'u', 'f', 'c')
     order by table_schema desc, table_name, contype, definition`,
  );

  const tables = new Map<string, SchemaTable>();

  const tableFor = (schema: string, table: string): SchemaTable => {
    const id = `${schema}.${table}`;
    let entry = tables.get(id);
    if (!entry) {
      entry = { schema, table, columns: [], constraints: [] };
      tables.set(id, entry);
    }
    return entry;
  };

  for (const row of columns.rows) {
    if (IGNORED_TABLES.has(`${row.table_schema}.${row.table_name}`)) continue;
    tableFor(row.table_schema, row.table_name).columns.push({
      name: row.column_name,
      type: row.data_type,
      nullable: row.is_nullable === "YES",
      default: row.column_default,
    });
  }

  for (const row of constraints.rows) {
    if (IGNORED_TABLES.has(`${row.table_schema}.${row.table_name}`)) continue;
    const kind = KINDS[row.contype];
    if (!kind) continue;
    tableFor(row.table_schema, row.table_name).constraints.push({
      kind,
      definition: row.definition,
    });
  }

  return [...tables.values()];
}
