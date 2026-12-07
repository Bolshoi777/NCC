export type Parser<T> = (value: unknown, path?: string) => T;
export type Parsed<P> = P extends Parser<infer T> ? T : never;

export class ValidationError extends Error {
  constructor(field: string, rule: string) {
    super(field + ": " + rule);
  }
}

export function reject(path: string, rule: string): never {
  throw new ValidationError(path, rule);
}

export function record(input: unknown, path = "$"): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) reject(path, "expected object");
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) reject(path, "unsafe object");
  for (const key of Object.keys(input)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") reject(path, "unsafe key");
  }
  return input as Record<string, unknown>;
}

export function shape<S extends Record<string, Parser<unknown>>>(fields: S): Parser<{ [K in keyof S]: Parsed<S[K]> }> {
  return (input, path = "$") => {
    const source = record(input, path);
    for (const key of Object.keys(source)) if (!Object.hasOwn(fields, key)) reject(path + "." + key, "unknown field");
    return Object.fromEntries(Object.entries(fields).map(([key, parse]) => [
      key, parse(Object.hasOwn(source, key) ? source[key] : undefined, path + "." + key),
    ])) as { [K in keyof S]: Parsed<S[K]> };
  };
}

export const text = (max: number, min = 1): Parser<string> => (value, path = "$") => {
  if (typeof value !== "string" || value.length > max || value.trim().length < min || value.includes("\0")) {
    reject(path, "invalid text (maximum " + max + " characters)");
  }
  return value;
};

export const integer = (min: number, max = Number.MAX_SAFE_INTEGER): Parser<number> => (value, path = "$") => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) reject(path, "invalid integer");
  return value;
};

export function oneOf<const T extends readonly string[]>(...values: T): Parser<T[number]> {
  return (input, path = "$") => {
    if (typeof input !== "string" || !values.includes(input)) reject(path, "expected " + values.join(", "));
    return input;
  };
}

export const bool: Parser<boolean> = (input, path = "$") => {
  if (typeof input !== "boolean") reject(path, "expected boolean");
  return input;
};
export const nullable = <T>(parse: Parser<T>): Parser<T | null> => (value, path) => value === null ? null : parse(value, path);
export const optional = <T>(parse: Parser<T>): Parser<T | undefined> => (value, path) => value === undefined ? undefined : parse(value, path);

export const array = <T>(parse: Parser<T>, max: number, min = 0): Parser<T[]> => (value, path = "$") => {
  if (!Array.isArray(value) || value.length < min || value.length > max) reject(path, "invalid array size (maximum " + max + ")");
  return Array.from(value, (item, index) => parse(item, path + "[" + index + "]"));
};

export const uuid: Parser<string> = (value, path = "$") => {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) reject(path, "expected UUID");
  return value.toLowerCase();
};

export const timestamp: Parser<string> = (value, path = "$") => {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) {
    reject(path, "expected ISO date/time with timezone");
  }
  const calendar = Date.parse(value.slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(calendar) || new Date(calendar).toISOString().slice(0, 10) !== value.slice(0, 10) || Number(value.slice(11, 13)) > 23) {
    reject(path, "invalid calendar date");
  }
  return new Date(value).toISOString();
};

export const hexDigest: Parser<string> = (input, path = "$") => {
  if (typeof input !== "string" || !/^[0-9a-f]{64}$/.test(input)) reject(path, "expected SHA-256 digest");
  return input;
};

export function unique<T>(items: readonly T[], key: (item: T) => string, path: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const id = key(item);
    if (seen.has(id)) reject(path, "duplicate identifier " + id);
    seen.add(id);
  }
}

export function boundedJson(input: unknown, bytes: number): void {
  let total = 0;
  let nodes = 0;
  const encoder = new TextEncoder();
  function visit(value: unknown, depth: number): void {
    if (++nodes > 2_000_000 || depth > 30) reject("$", "JSON nesting or item limit exceeded");
    total += 4;
    if (typeof value === "string") total += encoder.encode(value).byteLength;
    else if (Array.isArray(value)) {
      if (value.length > 100_000) reject("$", "JSON array limit exceeded");
      for (const item of value) visit(item, depth + 1);
    } else if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(record(value))) {
        total += encoder.encode(key).byteLength;
        visit(item, depth + 1);
      }
    } else if (typeof value !== "boolean" && (typeof value !== "number" || !Number.isFinite(value)) && value !== null) {
      reject("$", "expected JSON data");
    }
    if (total > bytes * 4) reject("$", "JSON size limit exceeded");
  }
  visit(input, 0);
  if (encoder.encode(JSON.stringify(input)).byteLength > bytes) reject("$", "JSON size limit exceeded");
}

export function decodeJson(input: unknown, bytes: number): unknown {
  const value = text(bytes)(input);
  if (new TextEncoder().encode(value).byteLength > bytes) reject("$", "JSON size limit exceeded");
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { reject("$", "invalid JSON"); }
  boundedJson(parsed, bytes);
  return parsed;
}

