import { describe, it, expect, vi } from "vitest";

// No createRequest mock here: the real one must hand out the open transaction's requests.
vi.mock("../../src/config/EnvironmentManager.js", () => ({
  getEnvironmentManager: async () => ({
    getEnvironment: () => ({ name: "local", database: "master" }),
    isDatabaseAllowed: () => ({ allowed: true }),
  }),
}));

import { UpdateDataTool } from "../../src/tools/UpdateDataTool.js";

/** A transaction stand-in that records every query its requests run. */
function fakeTransaction() {
  const queries: string[] = [];
  const transaction = {
    request() {
      const bound: Record<string, unknown> = {};
      return {
        input(name: string, ...rest: unknown[]) {
          bound[name] = rest[rest.length - 1];
          return this;
        },
        async query(sql: string) {
          queries.push(sql);
          if (sql.includes("sys.databases")) return { recordset: [{ name: bound.dbName }] };
          return { recordset: [{ affectedRows: 1 }], rowsAffected: [1] };
        },
      };
    },
  };
  return { transaction, queries };
}

// WHY: inside begin_transaction, the lookup and the write must run on the open transaction, not the pool.
describe("update_data inside an open transaction", () => {
  it("runs the lookup and the update on the transaction", async () => {
    const { transaction, queries } = fakeTransaction();
    const res = await new UpdateDataTool().run({
      tableName: "[commandcenter-259].dbo.ScanRuns",
      updates: { Status: "Done" },
      filters: [{ column: "Id", operator: "=", value: 1 }],
      confirmUpdate: true,
      pool: {},
      transaction,
    });
    expect(res.success).toBe(true);
    expect(queries.some((q) => q.includes("sys.databases"))).toBe(true);
    expect(queries.at(-1)).toMatch(/^UPDATE \[commandcenter-259\]\.\[dbo\]\.\[ScanRuns\] SET/);
  });
});
