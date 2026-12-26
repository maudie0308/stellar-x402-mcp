export interface MarkdownTableExtractInput {
  markdown: string;
  coerceTypes?: boolean;
}

export interface ExtractedMarkdownTable {
  index: number;
  heading?: string;
  headers: string[];
  alignments: Array<"left" | "center" | "right">;
  rowCount: number;
  rows: Array<Record<string, string | number | boolean | null>>;
}

export interface MarkdownTableExtractOutput {
  tableCount: number;
  totalRows: number;
  tables: ExtractedMarkdownTable[];
}

function splitMarkdownRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isSeparatorLine(line: string): boolean {
  if (!line.includes("|") && !line.includes("-")) return false;
  const cells = splitMarkdownRow(line);
  if (cells.length === 0) return false;
  return cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function parseAlignments(line: string): Array<"left" | "center" | "right"> {
  return splitMarkdownRow(line).map((cell) => {
    const starts = cell.startsWith(":");
    const ends = cell.endsWith(":");
    if (starts && ends) return "center";
    if (ends) return "right";
    return "left";
  });
}

function coerceCell(raw: string, coerceTypes: boolean): string | number | boolean | null {
  if (!coerceTypes) return raw;
  if (raw === "" || raw.toLowerCase() === "null") return null;
  if (raw.toLowerCase() === "true") return true;
  if (raw.toLowerCase() === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    if (Number.isFinite(num)) return num;
  }
  return raw;
}

export function runMarkdownTableExtract(input: MarkdownTableExtractInput): MarkdownTableExtractOutput {
  if (!input || typeof input.markdown !== "string") {
    throw new Error("markdown_table_extract requires a 'markdown' string.");
  }

  const coerceTypes = input.coerceTypes ?? true;
  const lines = input.markdown.replace(/\r\n/g, "\n").split("\n");
  const tables: ExtractedMarkdownTable[] = [];
  let currentHeading: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(line);
    if (headingMatch) {
      currentHeading = headingMatch[1].trim();
      continue;
    }

    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isSeparatorLine(lines[i + 1].trim())
    ) {
      const headers = splitMarkdownRow(line);
      const alignments = parseAlignments(lines[i + 1].trim());
      if (headers.length === alignments.length && headers.length > 0) {
        const rows: Array<Record<string, string | number | boolean | null>> = [];
        let j = i + 2;
        while (j < lines.length) {
          const rowLine = lines[j].trim();
          if (!rowLine || !rowLine.includes("|")) break;
          const cells = splitMarkdownRow(rowLine);
          const record: Record<string, string | number | boolean | null> = {};
          headers.forEach((header, idx) => {
            record[header] = coerceCell(cells[idx] ?? "", coerceTypes);
          });
          rows.push(record);
          j += 1;
        }
        tables.push({
          index: tables.length,
          ...(currentHeading ? { heading: currentHeading } : {}),
          headers,
          alignments,
          rowCount: rows.length,
          rows,
        });
        i = j - 1;
      }
    }
  }

  return {
    tableCount: tables.length,
    totalRows: tables.reduce((acc, t) => acc + t.rowCount, 0),
    tables,
  };
}
