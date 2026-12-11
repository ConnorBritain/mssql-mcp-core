import { Tool } from "@modelcontextprotocol/sdk/types.js";
import { createRequest } from "../transactions/TransactionManager.js";
import { quoteName, InvalidIdentifierError } from "../security/sqlIdentifier.js";
import { tableReference, validateColumnNames } from "../security/columnPolicy.js";
import { DATABASE_PROPERTY, DatabaseAccessError, resolveTargetTable } from "../security/targetTable.js";
export class InsertDataTool implements Tool {
  [key: string]: any;
  name = "insert_data";
  description = "Inserts one or more records into an MSSQL table. Pass data as an object (single) or array of objects (batch). Uses parameterized queries for safety.";
  inputSchema = {
    type: "object",
    properties: {
      tableName: { 
        type: "string", 
        description: "Name of the table to insert data into" 
      },
      database: DATABASE_PROPERTY,
      environment: {
        type: "string",
        description: "Optional environment name to target.",
      },
      data: {
        oneOf: [
          { 
            type: "object", 
            description: "Single record data object with column names as keys and values as the data to insert. Example: {\"name\": \"John\", \"age\": 30}" 
          },
          { 
            type: "array", 
            items: { type: "object" },
            description: "Array of data objects for multiple record insertion. Each object must have identical column structure. Example: [{\"name\": \"John\", \"age\": 30}, {\"name\": \"Jane\", \"age\": 25}]" 
          }
        ]
      },
    },
    required: ["tableName", "data"],
  } as any;
  async run(params: any) {
    try {
      const { tableName, data } = params;
      // Check if data is an array (multiple records) or single object
      const isMultipleRecords = Array.isArray(data);
      const records = isMultipleRecords ? data : [data];
      if (records.length === 0) {
        return {
          success: false,
          message: "No data provided for insertion",
        };
      }
      // Validate that all records have the same columns
      const firstRecordColumns = Object.keys(records[0]).sort();
      for (let i = 1; i < records.length; i++) {
        const currentColumns = Object.keys(records[i]).sort();
        if (JSON.stringify(firstRecordColumns) !== JSON.stringify(currentColumns)) {
          return {
            success: false,
            message: `Column mismatch: Record ${i + 1} has different columns than the first record. Expected columns: [${firstRecordColumns.join(', ')}], but got: [${currentColumns.join(', ')}]`,
          };
        }
      }
      const columnDecision = validateColumnNames(
        params.environmentPolicy,
        tableReference(tableName),
        firstRecordColumns,
      );
      if (!columnDecision.allowed) {
        return { success: false, message: columnDecision.reason, error: "COLUMN_ACCESS_DENIED" };
      }

      // Validate identifiers up front, before any query executes.
      let table: string;
      let columns: string;
      try {
        columns = firstRecordColumns.map(quoteName).join(", ");
        table = (await resolveTargetTable(params, tableName)).table;
      } catch (e) {
        if (e instanceof InvalidIdentifierError) {
          return { success: false, message: e.message, error: "INVALID_REQUEST" };
        }
        if (e instanceof DatabaseAccessError) {
          return { success: false, message: e.message, error: e.code };
        }
        throw e;
      }
      const request = createRequest(params);
      if (isMultipleRecords) {
        // Multiple records insert using VALUES clause - works for 1 or more records
        const valueClauses: string[] = [];
        records.forEach((record, recordIndex) => {
          const valueParams = firstRecordColumns
            .map((column, columnIndex) => `@value${recordIndex}_${columnIndex}`)
            .join(", ");
          valueClauses.push(`(${valueParams})`);
          // Add parameters for this record
          firstRecordColumns.forEach((column, columnIndex) => {
            request.input(`value${recordIndex}_${columnIndex}`, record[column]);
          });
        });
        const query = `INSERT INTO ${table} (${columns}) VALUES ${valueClauses.join(", ")}`;
        await request.query(query);
        return {
          success: true,
          message: `Successfully inserted ${records.length} record${records.length > 1 ? 's' : ''} into ${tableName}`,
          recordsInserted: records.length,
        };
      } else {
        // Single record insert (when data is passed as single object)
        const values = firstRecordColumns
          .map((column, index) => `@value${index}`)
          .join(", ");
        firstRecordColumns.forEach((column, index) => {
          request.input(`value${index}`, records[0][column]);
        });
        const query = `INSERT INTO ${table} (${columns}) VALUES (${values})`;
        await request.query(query);
        return {
          success: true,
          message: `Successfully inserted 1 record into ${tableName}`,
          recordsInserted: 1,
        };
      }
    } catch (error) {
      console.error("Error inserting data:", error);
      return {
        success: false,
        message: `Failed to insert data: ${error}`,
      };
    }
  }
}