import { describe, it, expect, beforeEach, vi } from "vitest";

// Captures every query and bound input. `sys.databases` lookups answer from `databases`,
// case-insensitive like a default-collation server; other queries report `count` rows.
const h = vi.hoisted(() => {
  const state = {
    queries: [] as string[],
    inputs: [] as { name: string; value: unknown }[],
    databases: [] as string[],
    count: 1,
    lookupError: undefined as Error | undefined,
  };
  const make = () => {
    const bound: Record<string, unknown> = {};
    return {
      input(name: string, ...rest: unknown[]) {
        const value = rest[rest.length - 1];
        bound[name] = value;
        state.inputs.push({ name, value });
        return this;
      },
      async query(sql: string) {
        state.queries.push(sql);
        if (sql.includes("sys.databases")) {
          if (state.lookupError) throw state.lookupError;
          const wanted = String(bound.dbName).toLowerCase();
          const name = state.databases.find((db) => db.toLowerCase() === wanted);
          return { recordset: [{ name: name ?? null }] };
        }
        return { recordset: [{ affectedRows: state.count }], rowsAffected: [state.count] };
      },
    };
  };
  return { state, make };
});

vi.mock("../../src/transactions/TransactionManager.js", () => ({
  createRequest: () => h.make(),
}));

// A server-level environment on `master` with the system databases denied.
vi.mock("../../src/config/EnvironmentManager.js", () => ({
  getEnvironmentManager: async () => ({
    getEnvironment: () => ({ name: "local", database: "master" }),
    isDatabaseAllowed: (_env: string | undefined, name: string) =>
      ["master", "model", "msdb", "tempdb"].includes(name.toLowerCase())
        ? { allowed: false, reason: `Database '${name}' is in the denied list for environment 'local'.` }
        : { allowed: true },
  }),
}));

import { UpdateDataTool } from "../../src/tools/UpdateDataTool.js";
import { DeleteDataTool } from "../../src/tools/DeleteDataTool.js";
import { InsertDataTool } from "../../src/tools/InsertDataTool.js";
import { ExecuteTransactionTool } from "../../src/tools/ExecuteTransactionTool.js";
import { DATABASE_LOOKUP } from "../../src/security/targetTable.js";

const okFilters = [{ column: "Id", operator: "=", value: 1 }];
const writes = () => h.state.queries.filter((q) => !q.includes("sys.databases"));

beforeEach(() => {
  h.state.queries.length = 0;
  h.state.inputs.length = 0;
  h.state.databases = ["master", "msdb", "commandcenter-259"];
  h.state.count = 1;
  h.state.lookupError = undefined;
});

describe("write tools — a database with a hyphen", () => {
  it("update_data writes to a bracketed three-part name", async () => {
    const res = await new UpdateDataTool().run({
      tableName: "[commandcenter-259].dbo.ScanRuns",
      updates: { Status: "Done" },
      filters: okFilters,
      confirmUpdate: true,
      pool: {},
    });
    expect(res.success).toBe(true);
    expect(writes().at(-1)).toMatch(/^UPDATE \[commandcenter-259\]\.\[dbo\]\.\[ScanRuns\] SET/);
  });

  it("insert_data writes with the database argument", async () => {
    const res = await new InsertDataTool().run({
      tableName: "dbo.ScanRuns",
      database: "commandcenter-259",
      data: { Status: "New" },
      pool: {},
    });
    expect(res.success).toBe(true);
    expect(writes()).toEqual(["INSERT INTO [commandcenter-259].[dbo].[ScanRuns] ([Status]) VALUES (@value0)"]);
  });

  it("delete_data writes to an unbracketed three-part name", async () => {
    const res = await new DeleteDataTool().run({
      tableName: "commandcenter-259.dbo.ScanRuns",
      filters: okFilters,
      confirmDelete: true,
      pool: {},
    });
    expect(res.success).toBe(true);
    expect(writes().at(-1)).toMatch(/^DELETE FROM \[commandcenter-259\]\.\[dbo\]\.\[ScanRuns\] WHERE/);
  });

  // WHY: the SQL gets the name SQL Server stored, never the caller's text.
  it("quotes the stored name, not the input", async () => {
    await new InsertDataTool().run({
      tableName: "dbo.ScanRuns",
      database: "CommandCenter-259",
      data: { Status: "New" },
      pool: {},
    });
    expect(writes()[0]).toContain("[commandcenter-259].[dbo].[ScanRuns]");
  });

  it("binds the database name as a parameter in the lookup", async () => {
    await new InsertDataTool().run({ tableName: "dbo.T", database: "commandcenter-259", data: { A: 1 }, pool: {} });
    expect(h.state.queries[0]).toBe(DATABASE_LOOKUP);
    expect(h.state.inputs[0]).toEqual({ name: "dbName", value: "commandcenter-259" });
  });
});

describe("write tools — database rules", () => {
  // WHY: a three-part name must not skip deniedDatabases.
  it("delete_data refuses a denied database before any write query", async () => {
    const res = await new DeleteDataTool().run({
      tableName: "master.dbo.spt_values",
      filters: okFilters,
      confirmDelete: true,
      pool: {},
    });
    expect(res.error).toBe("DATABASE_ACCESS_DENIED");
    expect(writes()).toHaveLength(0);
  });

  // WHY: a pooled connection can still sit in another database after read_data's `USE`.
  it("pins a write with no database to the environment's database", async () => {
    const res = await new UpdateDataTool().run({
      tableName: "dbo.T",
      updates: { A: 1 },
      filters: okFilters,
      confirmUpdate: true,
      pool: {},
    });
    expect(res.error).toBe("DATABASE_ACCESS_DENIED");
    expect(h.state.inputs).toContainEqual({ name: "dbName", value: "master" });
    expect(writes()).toHaveLength(0);
  });

  it("update_data refuses a denied database given as an argument", async () => {
    const res = await new UpdateDataTool().run({
      tableName: "dbo.T",
      database: "MASTER",
      updates: { A: 1 },
      filters: okFilters,
      confirmUpdate: true,
      pool: {},
    });
    expect(res.error).toBe("DATABASE_ACCESS_DENIED");
    expect(writes()).toHaveLength(0);
  });

  it("refuses a database the server does not have", async () => {
    const res = await new InsertDataTool().run({
      tableName: "[x]]; DROP TABLE Users--].dbo.T",
      data: { A: 1 },
      pool: {},
    });
    expect(res.error).toBe("DATABASE_NOT_FOUND");
    expect(writes()).toHaveLength(0);
  });

  it("still rejects a malicious table part before any query", async () => {
    const res = await new UpdateDataTool().run({
      tableName: "[commandcenter-259].dbo.[T]; DROP TABLE Users--",
      updates: { A: 1 },
      filters: okFilters,
      pool: {},
    });
    expect(res.error).toBe("INVALID_REQUEST");
    expect(h.state.queries).toHaveLength(0);
  });

  it("rejects a linked-server name before any query", async () => {
    const res = await new DeleteDataTool().run({ tableName: "srv.db.dbo.T", filters: okFilters, pool: {} });
    expect(res.error).toBe("INVALID_REQUEST");
    expect(h.state.queries).toHaveLength(0);
  });

  it("execute_transaction refuses a denied database before the transaction opens", async () => {
    const res = await new ExecuteTransactionTool().run({
      operations: [{ type: "insert", tableName: "msdb.dbo.T", data: { A: 1 } }],
      pool: {},
    });
    expect(res.error).toBe("DATABASE_ACCESS_DENIED");
    expect(writes()).toHaveLength(0);
  });

  // WHY: SQL Server truncates an over-long nvarchar(128) parameter, so the lookup could match another database.
  it("rejects a database name over 128 characters before the lookup", async () => {
    h.state.databases.push("a".repeat(128));
    const res = await new InsertDataTool().run({
      tableName: "dbo.T",
      database: "a".repeat(128) + "-other",
      data: { A: 1 },
      pool: {},
    });
    expect(res.error).toBe("INVALID_REQUEST");
    expect(h.state.queries).toHaveLength(0);
  });

  it("execute_transaction returns a failure when the lookup cannot run", async () => {
    h.state.lookupError = new Error("connection lost");
    const res = await new ExecuteTransactionTool().run({
      operations: [{ type: "insert", tableName: "dbo.T", database: "commandcenter-259", data: { A: 1 } }],
      pool: {},
    });
    expect(res.error).toBe("TRANSACTION_FAILED");
    expect(res.message).toContain("connection lost");
  });
});
