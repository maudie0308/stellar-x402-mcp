import { describe, expect, it } from "vitest";
import { runCsvReconcileDiff } from "../src/tools/csvReconcileDiff.js";
import { runJsonSchemaAudit } from "../src/tools/jsonSchemaAudit.js";
import { runMarkdownTableExtract } from "../src/tools/markdownTableExtract.js";
import { getRegisteredTool, listMcpTools } from "../src/tools/registry.js";

describe("MCP Deterministic Utility Tools", () => {
  it("lists all 3 registered tools with XLM stroops pricing", () => {
    const tools = listMcpTools();
    expect(tools.map((t) => t.name)).toEqual([
      "json_schema_audit",
      "csv_reconcile_diff",
      "markdown_table_extract",
    ]);
    for (const tool of tools) {
      expect(tool.pricing.scheme).toBe("stellar-soroban-sep41");
      expect(tool.pricing.assetCode).toBe("XLM");
      expect(BigInt(tool.pricing.amountStroops)).toBeGreaterThan(0n);
      expect(getRegisteredTool(tool.name)).toBeDefined();
    }
  });

  describe("json_schema_audit", () => {
    const schema = {
      type: "object",
      required: ["network", "amountStroops", "tags"],
      additionalProperties: false,
      properties: {
        network: { type: "string", enum: ["stellar:testnet", "stellar:mainnet"] },
        amountStroops: { type: "integer", minimum: 1000, maximum: 10_000_000 },
        memo: { type: "string", minLength: 2, maxLength: 16, pattern: "^[a-z0-9_-]+$" },
        tags: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
        },
      },
    };

    it("passes a conforming payload", () => {
      const result = runJsonSchemaAudit({
        schema,
        payload: {
          network: "stellar:testnet",
          amountStroops: 500_000,
          memo: "mcp_call-1",
          tags: ["x402", "soroban"],
        },
      });
      expect(result.valid).toBe(true);
      expect(result.errorCount).toBe(0);
      expect(result.checkedPaths).toBeGreaterThanOrEqual(5);
    });

    it("detects missing required keys, enum violations, bounds, regex, and additionalProperties", () => {
      const result = runJsonSchemaAudit({
        schema,
        payload: {
          network: "ethereum:mainnet",
          amountStroops: 50,
          memo: "INVALID SPACE!",
          extraField: true,
        },
      });
      expect(result.valid).toBe(false);
      const rules = result.errors.map((e) => e.rule);
      expect(rules).toContain("required");
      expect(rules).toContain("enum");
      expect(rules).toContain("minimum");
      expect(rules).toContain("pattern");
      expect(rules).toContain("additionalProperties");
    });
  });

  describe("csv_reconcile_diff", () => {
    it("computes added, removed, modified rows and exact numeric drift", () => {
      const baselineCsv = [
        "tx_id,merchant,amount_xlm,note",
        'T1,"Orbit, Inc",10.50,paid',
        "T2,SorobanLab,4.25,pending",
        "T3,OldVendor,2.00,paid",
      ].join("\n");

      const candidateCsv = [
        "tx_id,merchant,amount_xlm,note",
        'T1,"Orbit, Inc",10.50,paid',
        "T2,SorobanLab,6.25,paid",
        "T4,NewVendor,1.75,paid",
      ].join("\n");

      const diff = runCsvReconcileDiff({
        baselineCsv,
        candidateCsv,
        keyColumn: "tx_id",
        numericColumns: ["amount_xlm"],
      });

      expect(diff.summary).toEqual({
        baselineRows: 3,
        candidateRows: 3,
        added: 1,
        removed: 1,
        modified: 1,
        unchanged: 1,
      });
      expect(diff.numericDrift.amount_xlm).toEqual({
        baselineSum: 16.75,
        candidateSum: 18.5,
        delta: 1.75,
      });
      expect(diff.modifiedRows[0]).toEqual({
        key: "T2",
        changes: {
          amount_xlm: { before: "4.25", after: "6.25" },
          note: { before: "pending", after: "paid" },
        },
      });
    });

    it("throws when keyColumn is absent from headers", () => {
      expect(() =>
        runCsvReconcileDiff({
          baselineCsv: "a,b\n1,2",
          candidateCsv: "a,b\n1,2",
          keyColumn: "missing",
        })
      ).toThrow(/not found/);
    });
  });

  describe("markdown_table_extract", () => {
    it("extracts multiple GFM tables with headings, alignments, and primitive coercion", () => {
      const md = [
        "# OrbitGate Pricing",
        "",
        "| Tool | Stroops | Active | Note |",
        "| :--- | ---: | :---: | --- |",
        "| json_schema_audit | 500000 | true | schema\\|rules |",
        "| csv_reconcile_diff | 750000 | false | null |",
        "",
        "## Network",
        "| Key | Value |",
        "| --- | --- |",
        "| Asset | XLM |",
      ].join("\n");

      const out = runMarkdownTableExtract({ markdown: md, coerceTypes: true });
      expect(out.tableCount).toBe(2);
      expect(out.totalRows).toBe(3);
      expect(out.tables[0].heading).toBe("OrbitGate Pricing");
      expect(out.tables[0].alignments).toEqual(["left", "right", "center", "left"]);
      expect(out.tables[0].rows[0]).toEqual({
        Tool: "json_schema_audit",
        Stroops: 500000,
        Active: true,
        Note: "schema|rules",
      });
      expect(out.tables[0].rows[1].Note).toBeNull();
      expect(out.tables[1].heading).toBe("Network");
    });
  });
});
