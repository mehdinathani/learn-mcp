// Vite serves a file as text when it is imported with the `?raw` suffix, and the
// tests use that to apply the auth migration to their own D1 database.
declare module "*.sql?raw" {
  const sql: string;
  export default sql;
}
