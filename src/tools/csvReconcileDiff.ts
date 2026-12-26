export interface CsvReconcileDiffInput {
  baselineCsv: string;
  candidateCsv: string;
  keyColumn: string;
  numericColumns?: string[];
}

export interface CsvModifiedRow {
  key: string;
  changes: Record<string, { before: string; after: string }>;
}

export interface NumericDriftSummary {
  baselineSum: number;
  candidateSum: number;
  delta: number;
}

export interface CsvReconcileDiffOutput {
  keyColumn: string;
  summary: {
    baselineRows: number;
    candidateRows: number;
    added: number;
    removed: number;
    modified: number;
    unchanged: number;
  };
  numericDrift: Record<string, NumericDriftSummary>;
  addedRows: Array<Record<string, string>>;
  removedRows: Array<Record<string, string>>;
  modifiedRows: CsvModifiedRow[];
}

function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  const normalized = csvText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\n") {
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) {
    rows.push(row);
  }
  return rows;
}

function parseCsvRecords(csvText: string): { headers: string[]; records: Array<Record<string, string>> } {
  const rows = parseCsvRows(csvText);
  if (rows.length === 0) {
    return { headers: [], records: [] };
  }
  const headers = rows[0];
  const records = rows.slice(1).map((cols) => {
    const obj: Record<string, string> = {};
    headers.forEach((header, idx) => {
      obj[header] = cols[idx] ?? "";
    });
    return obj;
  });
  return { headers, records };
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function runCsvReconcileDiff(input: CsvReconcileDiffInput): CsvReconcileDiffOutput {
  if (!input || typeof input.baselineCsv !== "string" || typeof input.candidateCsv !== "string") {
    throw new Error("csv_reconcile_diff requires 'baselineCsv' and 'candidateCsv' strings.");
  }
  if (!input.keyColumn || typeof input.keyColumn !== "string") {
    throw new Error("csv_reconcile_diff requires a non-empty 'keyColumn' string.");
  }

  const baseline = parseCsvRecords(input.baselineCsv);
  const candidate = parseCsvRecords(input.candidateCsv);

  if (baseline.headers.length > 0 && !baseline.headers.includes(input.keyColumn)) {
    throw new Error(`keyColumn "${input.keyColumn}" not found in baselineCsv headers.`);
  }
  if (candidate.headers.length > 0 && !candidate.headers.includes(input.keyColumn)) {
    throw new Error(`keyColumn "${input.keyColumn}" not found in candidateCsv headers.`);
  }

  const baseMap = new Map<string, Record<string, string>>();
  for (const rec of baseline.records) {
    baseMap.set(rec[input.keyColumn], rec);
  }

  const candMap = new Map<string, Record<string, string>>();
  for (const rec of candidate.records) {
    candMap.set(rec[input.keyColumn], rec);
  }

  const allColumns = Array.from(new Set([...baseline.headers, ...candidate.headers]));
  const addedRows: Array<Record<string, string>> = [];
  const removedRows: Array<Record<string, string>> = [];
  const modifiedRows: CsvModifiedRow[] = [];
  let unchanged = 0;

  for (const [key, baseRec] of baseMap.entries()) {
    const candRec = candMap.get(key);
    if (!candRec) {
      removedRows.push(baseRec);
      continue;
    }
    const changes: Record<string, { before: string; after: string }> = {};
    for (const col of allColumns) {
      const before = baseRec[col] ?? "";
      const after = candRec[col] ?? "";
      if (before !== after) {
        changes[col] = { before, after };
      }
    }
    if (Object.keys(changes).length > 0) {
      modifiedRows.push({ key, changes });
    } else {
      unchanged += 1;
    }
  }

  for (const [key, candRec] of candMap.entries()) {
    if (!baseMap.has(key)) {
      addedRows.push(candRec);
    }
  }

  const numericDrift: Record<string, NumericDriftSummary> = {};
  for (const col of input.numericColumns ?? []) {
    const baselineSum = baseline.records.reduce((acc, r) => {
      const parsed = Number.parseFloat(r[col] ?? "");
      return Number.isFinite(parsed) ? acc + parsed : acc;
    }, 0);
    const candidateSum = candidate.records.reduce((acc, r) => {
      const parsed = Number.parseFloat(r[col] ?? "");
      return Number.isFinite(parsed) ? acc + parsed : acc;
    }, 0);
    numericDrift[col] = {
      baselineSum: round6(baselineSum),
      candidateSum: round6(candidateSum),
      delta: round6(candidateSum - baselineSum),
    };
  }

  return {
    keyColumn: input.keyColumn,
    summary: {
      baselineRows: baseline.records.length,
      candidateRows: candidate.records.length,
      added: addedRows.length,
      removed: removedRows.length,
      modified: modifiedRows.length,
      unchanged,
    },
    numericDrift,
    addedRows,
    removedRows,
    modifiedRows,
  };
}
