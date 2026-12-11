import sql from "mssql";
import { getEnvironmentManager } from "../config/EnvironmentManager.js";
import { createRequest } from "../transactions/TransactionManager.js";
import { InvalidIdentifierError, quoteQualified, splitQualified, unbracket } from "./sqlIdentifier.js";

/** SQL Server `sysname` limit. */
const MAX_DATABASE_NAME_LENGTH = 128;

/** Returns the server's spelling of `@dbName`, or no name when the database is missing or unreachable. */
export const DATABASE_LOOKUP =
  "SELECT COALESCE((SELECT name FROM sys.databases WHERE name = @dbName), " +
  "CASE WHEN HAS_DBACCESS(@dbName) = 1 THEN @dbName END) AS name";

/** `database` input for the write tools. */
export const DATABASE_PROPERTY = {
  type: "string",
  description:
    "Optional: target database for server-level access environments, e.g. 'my-db'. Same as a three-part tableName ('[my-db].dbo.Orders').",
} as const;

export class DatabaseAccessError extends Error {
  constructor(
    message: string,
    readonly code: "DATABASE_ACCESS_DENIED" | "DATABASE_NOT_FOUND",
  ) {
    super(message);
    this.name = "DatabaseAccessError";
  }
}

/**
 * Splits a write target into an optional database and a `schema.table` name.
 *
 * - Accepts `Table`, `schema.Table`, `db.schema.Table` and `[db].[schema].[Table]`
 * - A database from the name and from the `database` argument must match
 * - Rejects four-part (linked-server) names
 */
export function splitTableName(raw: unknown, database?: unknown): { database?: string; table: string } {
  if (typeof raw !== "string") {
    throw new InvalidIdentifierError(raw, "must be a string");
  }
  if (database !== undefined && (typeof database !== "string" || database.trim().length === 0)) {
    throw new InvalidIdentifierError(database, "database must be a non-empty string");
  }

  const parts = splitQualified(raw);
  if (parts.length > 3) {
    throw new InvalidIdentifierError(raw, "linked-server names are not supported");
  }
  if (parts.length < 3) {
    return { database: database === undefined ? undefined : (database as string).trim(), table: raw };
  }

  const fromName = unbracket(parts[0]);
  const fromArg = database === undefined ? undefined : (database as string).trim();
  if (fromArg !== undefined && fromArg.toLowerCase() !== fromName.toLowerCase()) {
    throw new InvalidIdentifierError(raw, `database '${fromName}' does not match the database argument '${fromArg}'`);
  }
  return { database: fromArg ?? fromName, table: parts.slice(1).join(".") };
}

/** Bracket-quotes a database name with `QUOTENAME` semantics: any character, `]` doubled. */
export function quoteDatabaseName(name: string): string {
  if (name.length === 0 || name.length > MAX_DATABASE_NAME_LENGTH) {
    throw new InvalidIdentifierError(name, `database name must be 1 to ${MAX_DATABASE_NAME_LENGTH} characters`);
  }
  return `[${name.replace(/]/g, "]]")}]`;
}

/**
 * Resolves a write target to a quoted three-part name.
 *
 * - Schema and table keep the strict identifier allowlist
 * - No database given: the environment's configured database
 * - The database must exist and be reachable by the login; the name SQL Server returns is quoted
 * - The environment's database rules (access level, allowed and denied lists) apply to it
 *
 * @remarks
 * - Always three-part: `read_data` and `describe_table` run `USE [db]` on pooled connections, and
 *   mssql does not reset a connection on release, so a two-part name can resolve in any database
 * - `HAS_DBACCESS` covers logins without VIEW ANY DATABASE, which see only some `sys.databases` rows
 */
export async function resolveTargetTable(
  params: { pool: sql.ConnectionPool; transaction?: sql.Transaction; environment?: string; database?: unknown },
  tableName: unknown,
): Promise<{ table: string; database: string }> {
  const target = splitTableName(tableName, params.database);
  const table = quoteQualified(target.table);
  const envManager = await getEnvironmentManager();
  const database = target.database ?? envManager.getEnvironment(params.environment).database;
  // Length first: SQL Server truncates an over-long parameter, which could match another database.
  quoteDatabaseName(database);

  const request = createRequest(params);
  request.input("dbName", sql.NVarChar(MAX_DATABASE_NAME_LENGTH), database);
  const result = await request.query(DATABASE_LOOKUP);
  const storedName: unknown = result.recordset?.[0]?.name;
  if (typeof storedName !== "string") {
    throw new DatabaseAccessError(`Database '${database}' does not exist or the login cannot access it.`, "DATABASE_NOT_FOUND");
  }

  const check = envManager.isDatabaseAllowed(params.environment, storedName);
  if (!check.allowed) {
    throw new DatabaseAccessError(
      check.reason ?? `Access to database '${storedName}' is not allowed.`,
      "DATABASE_ACCESS_DENIED",
    );
  }

  return { table: `${quoteDatabaseName(storedName)}.${table}`, database: storedName };
}
