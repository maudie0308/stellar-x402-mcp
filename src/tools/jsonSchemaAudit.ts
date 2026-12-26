export interface SchemaAuditIssue {
  path: string;
  rule: string;
  message: string;
}

export interface JsonSchemaAuditInput {
  schema: Record<string, unknown>;
  payload: unknown;
}

export interface JsonSchemaAuditOutput {
  valid: boolean;
  errorCount: number;
  checkedPaths: number;
  errors: SchemaAuditIssue[];
}

function getJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") {
    return Number.isInteger(value) ? "integer" : "number";
  }
  return typeof value;
}

function matchesType(value: unknown, expected: string): boolean {
  const actual = getJsonType(value);
  if (expected === "number") {
    return actual === "number" || actual === "integer";
  }
  return actual === expected;
}

export function runJsonSchemaAudit(input: JsonSchemaAuditInput): JsonSchemaAuditOutput {
  if (!input || typeof input.schema !== "object" || input.schema === null || Array.isArray(input.schema)) {
    throw new Error("json_schema_audit requires a non-null object 'schema' field.");
  }

  const errors: SchemaAuditIssue[] = [];
  let checkedPaths = 0;

  function validate(schema: Record<string, unknown>, value: unknown, path: string): void {
    checkedPaths += 1;

    if (schema.type !== undefined) {
      const allowedTypes = Array.isArray(schema.type)
        ? schema.type.map(String)
        : [String(schema.type)];
      const matched = allowedTypes.some((t) => matchesType(value, t));
      if (!matched) {
        errors.push({
          path,
          rule: "type",
          message: `Expected type ${allowedTypes.join(" | ")}, received ${getJsonType(value)}`,
        });
        return;
      }
    }

    if (Array.isArray(schema.enum)) {
      const found = schema.enum.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value));
      if (!found) {
        errors.push({
          path,
          rule: "enum",
          message: `Value ${JSON.stringify(value)} is not in allowed enum ${JSON.stringify(schema.enum)}`,
        });
      }
    }

    if (typeof value === "string") {
      if (typeof schema.minLength === "number" && value.length < schema.minLength) {
        errors.push({
          path,
          rule: "minLength",
          message: `String length ${value.length} is below minimum ${schema.minLength}`,
        });
      }
      if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
        errors.push({
          path,
          rule: "maxLength",
          message: `String length ${value.length} exceeds maximum ${schema.maxLength}`,
        });
      }
      if (typeof schema.pattern === "string") {
        const regex = new RegExp(schema.pattern);
        if (!regex.test(value)) {
          errors.push({
            path,
            rule: "pattern",
            message: `String "${value}" does not match pattern /${schema.pattern}/`,
          });
        }
      }
    }

    if (typeof value === "number") {
      if (typeof schema.minimum === "number" && value < schema.minimum) {
        errors.push({
          path,
          rule: "minimum",
          message: `Value ${value} is less than minimum ${schema.minimum}`,
        });
      }
      if (typeof schema.maximum === "number" && value > schema.maximum) {
        errors.push({
          path,
          rule: "maximum",
          message: `Value ${value} exceeds maximum ${schema.maximum}`,
        });
      }
    }

    if (Array.isArray(value)) {
      if (typeof schema.minItems === "number" && value.length < schema.minItems) {
        errors.push({
          path,
          rule: "minItems",
          message: `Array length ${value.length} is below minItems ${schema.minItems}`,
        });
      }
      if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
        errors.push({
          path,
          rule: "maxItems",
          message: `Array length ${value.length} exceeds maxItems ${schema.maxItems}`,
        });
      }
      if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
        const itemSchema = schema.items as Record<string, unknown>;
        value.forEach((item, index) => {
          validate(itemSchema, item, `${path}[${index}]`);
        });
      }
    }

    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const properties =
        schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
          ? (schema.properties as Record<string, Record<string, unknown>>)
          : {};

      if (Array.isArray(schema.required)) {
        for (const reqKey of schema.required) {
          const key = String(reqKey);
          if (!Object.prototype.hasOwnProperty.call(record, key)) {
            errors.push({
              path: `${path}.${key}`,
              rule: "required",
              message: `Missing required property "${key}"`,
            });
          }
        }
      }

      if (schema.additionalProperties === false) {
        for (const key of Object.keys(record)) {
          if (!Object.prototype.hasOwnProperty.call(properties, key)) {
            errors.push({
              path: `${path}.${key}`,
              rule: "additionalProperties",
              message: `Unexpected additional property "${key}"`,
            });
          }
        }
      }

      for (const [key, propSchema] of Object.entries(properties)) {
        if (Object.prototype.hasOwnProperty.call(record, key) && propSchema && typeof propSchema === "object") {
          validate(propSchema, record[key], `${path}.${key}`);
        }
      }
    }
  }

  validate(input.schema, input.payload, "$");

  return {
    valid: errors.length === 0,
    errorCount: errors.length,
    checkedPaths,
    errors,
  };
}
