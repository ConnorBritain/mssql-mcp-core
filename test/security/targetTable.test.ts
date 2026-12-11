import { describe, it, expect } from "vitest";
import { quoteDatabaseName, splitTableName } from "../../src/security/targetTable.js";
import { InvalidIdentifierError } from "../../src/security/sqlIdentifier.js";

describe("splitTableName", () => {
  it("takes the database from a three-part name with a hyphen", () => {
    expect(splitTableName("commandcenter-259.dbo.ScanRuns")).toEqual({
      database: "commandcenter-259",
      table: "dbo.ScanRuns",
    });
  });

  it("takes the database from a bracketed three-part name", () => {
    expect(splitTableName("[commandcenter-259].[dbo].[ScanRuns]")).toEqual({
      database: "commandcenter-259",
      table: "[dbo].[ScanRuns]",
    });
  });

  it("takes the database from the argument for a two-part name", () => {
    expect(splitTableName("dbo.ScanRuns", " commandcenter-259 ")).toEqual({
      database: "commandcenter-259",
      table: "dbo.ScanRuns",
    });
  });

  it("leaves the database out when neither gives one", () => {
    expect(splitTableName("dbo.ScanRuns")).toEqual({ database: undefined, table: "dbo.ScanRuns" });
  });

  it("accepts a matching database in both places, case-insensitive", () => {
    expect(splitTableName("[CommandCenter-259].dbo.ScanRuns", "commandcenter-259").database).toBe("commandcenter-259");
  });

  // WHY: two different databases in one call is ambiguous; picking either one could write to the wrong database.
  it("rejects a database argument that differs from the name", () => {
    expect(() => splitTableName("other.dbo.ScanRuns", "commandcenter-259")).toThrow(InvalidIdentifierError);
  });

  // WHY: a linked server would leave this server and skip its database rules.
  it("rejects a four-part name", () => {
    expect(() => splitTableName("srv.db.dbo.T")).toThrow(/linked-server/);
  });

  it("rejects an empty database argument", () => {
    expect(() => splitTableName("dbo.T", "  ")).toThrow(InvalidIdentifierError);
  });
});

describe("quoteDatabaseName", () => {
  it("quotes a hyphenated name", () => {
    expect(quoteDatabaseName("commandcenter-259")).toBe("[commandcenter-259]");
  });

  // WHY: QUOTENAME semantics. A doubled `]` keeps any input inside one identifier.
  it("doubles a closing bracket so the name cannot break out", () => {
    expect(quoteDatabaseName("x]; DROP TABLE Users--")).toBe("[x]]; DROP TABLE Users--]");
  });

  it("rejects a name over 128 characters", () => {
    expect(() => quoteDatabaseName("a".repeat(129))).toThrow(InvalidIdentifierError);
  });
});

describe("splitTableName — escaped brackets", () => {
  // WHY: `]]` inside brackets is one `]`; a dot after it is still inside the name.
  it("keeps a dot after an escaped bracket inside the database part", () => {
    expect(splitTableName("[x]].y].dbo.T")).toEqual({ database: "x].y", table: "dbo.T" });
  });
});
