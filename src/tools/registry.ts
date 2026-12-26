import { formatStroopsToXlm } from "../stellar/config.js";
import type { McpToolDefinition } from "../types.js";
import { type CsvReconcileDiffInput, runCsvReconcileDiff } from "./csvReconcileDiff.js";
import { type JsonSchemaAuditInput, runJsonSchemaAudit } from "./jsonSchemaAudit.js";
import { type MarkdownTableExtractInput, runMarkdownTableExtract } from "./markdownTableExtract.js";

export interface RegisteredMcpTool {
  name: string;
  description: string;
  priceStroops: bigint;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => unknown;
}

const TOOLS: RegisteredMcpTool[] = [
  {
    name: "json_schema_audit",
    description:
      "Deterministic JSON Schema validator auditing payloads for type, required keys, bounds, regex patterns, enums, and additionalProperties.",
    priceStroops: 500_000n, // 0.05 XLM
    inputSchema: {
      type: "object",
      required: ["schema", "payload"],
      properties: {
        schema: {
          type: "object",
          description: "JSON Schema ruleset to audit against.",
        },
        payload: {
          description: "Arbitrary JSON payload to validate.",
        },
      },
    },
    execute: (args) => runJsonSchemaAudit(args as unknown as JsonSchemaAuditInput),
  },
  {
    name: "csv_reconcile_diff",
    description:
      "Reconciles two CSV datasets/ledgers by primary key, returning added, removed, modified rows and exact numeric column drift totals.",
    priceStroops: 750_000n, // 0.075 XLM
    inputSchema: {
      type: "object",
      required: ["baselineCsv", "candidateCsv", "keyColumn"],
      properties: {
        baselineCsv: { type: "string", description: "Baseline CSV text with header row." },
        candidateCsv: { type: "string", description: "Candidate CSV text with header row." },
        keyColumn: { type: "string", description: "Primary key column name for matching rows." },
        numericColumns: {
          type: "array",
          items: { type: "string" },
          description: "Optional numeric columns to compute aggregate drift across both CSVs.",
        },
      },
    },
    execute: (args) => runCsvReconcileDiff(args as unknown as CsvReconcileDiffInput),
  },
  {
    name: "markdown_table_extract",
    description:
      "Extracts all GFM Markdown pipe tables from a document into structured typed JSON records with column alignment metadata.",
    priceStroops: 350_000n, // 0.035 XLM
    inputSchema: {
      type: "object",
      required: ["markdown"],
      properties: {
        markdown: { type: "string", description: "Markdown text containing one or more GFM tables." },
        coerceTypes: {
          type: "boolean",
          description: "Whether to coerce numeric, boolean, and null strings into JSON primitives (default true).",
        },
      },
    },
    execute: (args) => runMarkdownTableExtract(args as unknown as MarkdownTableExtractInput),
  },
];

const TOOL_MAP = new Map<string, RegisteredMcpTool>(TOOLS.map((t) => [t.name, t]));

export function listMcpTools(): McpToolDefinition[] {
  return TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    pricing: {
      scheme: "stellar-soroban-sep41",
      assetCode: "XLM",
      amountStroops: tool.priceStroops.toString(),
      amountXlm: formatStroopsToXlm(tool.priceStroops),
    },
  }));
}

export function getRegisteredTool(name: string): RegisteredMcpTool | undefined {
  return TOOL_MAP.get(name);
}
