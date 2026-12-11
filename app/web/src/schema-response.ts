import { isApiObject, UUID_PATTERN } from "./api-response";

export type Schema = {
  readonly $ref?: string;
  readonly anyOf?: readonly Schema[];
  readonly type?: string | readonly string[];
  readonly enum?: readonly unknown[];
  readonly format?: string;
  readonly pattern?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly items?: Schema;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
};
const invalid = Symbol("invalid");
export function sanitize(value: unknown, schema: Schema, registry: Readonly<Record<string, Schema>>): unknown {
  if (schema.$ref) {
    const key = schema.$ref.split("/").at(-1) ?? "";
    return registry[key] ? sanitize(value, registry[key], registry) : invalid;
  }
  if (schema.anyOf) {
    for (const option of schema.anyOf) {
      const result = sanitize(value, option, registry);
      if (result !== invalid) return result;
    }
    return invalid;
  }
  const type =
    value === null
      ? "null"
      : Array.isArray(value)
        ? "array"
        : typeof value === "number" && Number.isInteger(value)
          ? "integer"
          : typeof value;
  const types = typeof schema.type === "string" ? [schema.type] : schema.type;
  if ((types && !types.includes(type)) || (schema.enum && !schema.enum.includes(value))) return invalid;
  if (typeof value === "string") {
    const length = [...value].length;
    if (
      length < (schema.minLength ?? 0) ||
      length > (schema.maxLength ?? Infinity) ||
      (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) ||
      (schema.format === "uuid" && !UUID_PATTERN.test(value)) ||
      (schema.format === "date-time" && !Number.isFinite(Date.parse(value)))
    )
      return invalid;
  }
  if (typeof value === "number" && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)))
    return invalid;
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity) || !schema.items)
      return invalid;
    const out = value.map((item) => sanitize(item, schema.items as Schema, registry));
    return out.includes(invalid) ? invalid : out;
  }
  if (isApiObject(value)) {
    if (!schema.properties || schema.required?.some((key) => !Object.hasOwn(value, key))) return invalid;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(schema.properties)) {
      if (!Object.hasOwn(value, key)) continue;
      const item = sanitize(value[key], child, registry);
      if (item === invalid) return invalid;
      out[key] = item;
    }
    return out;
  }
  return value;
}
