/**
 * Small, dependency-free helpers shared by several tools and the watch CLI:
 * time formatting, safe user-supplied regexes, value truncation, nested-JSON
 * decoding and SQL classification.
 */

/** Longest user-supplied regex pattern accepted (guards against pathological input). */
const MAX_REGEX_LENGTH = 500;

/**
 * Converts a Clockwork epoch time (seconds, possibly fractional) to an ISO-8601
 * UTC string with second precision, e.g. `2026-11-29T11:59:49Z`.
 * @param time - Epoch seconds
 * @returns ISO string, or undefined when the time is missing or not a finite number
 */
export function toIso(time: number | undefined | null): string | undefined {
  if (typeof time !== 'number' || !Number.isFinite(time)) {
    return undefined;
  }
  return new Date(Math.floor(time) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Returns a shallow copy of an object with `timeIso` added next to its `time`.
 * Objects without a numeric `time` are returned unchanged.
 * @param value - Object carrying an epoch `time`
 * @returns The object plus `timeIso`
 */
export function withIso<T extends object>(value: T): T & { timeIso?: string } {
  const time = (value as { time?: unknown }).time;
  const timeIso = typeof time === 'number' ? toIso(time) : undefined;
  return timeIso === undefined ? value : { ...value, timeIso };
}

/**
 * Compiles a user-supplied pattern into a case-insensitive RegExp.
 * @param pattern - Regex source
 * @param field - Parameter name, used in the error message
 * @returns Compiled regex
 * @throws Error naming the parameter when the pattern is too long or invalid
 */
export function compileRegex(pattern: string, field: string): RegExp {
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`Invalid ${field}: pattern longer than ${MAX_REGEX_LENGTH} characters`);
  }
  try {
    return new RegExp(pattern, 'i');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid ${field} regex "${pattern}": ${reason}`);
  }
}

/**
 * Deep-copies a value, cutting every string longer than `maxLength` and marking
 * how much was removed. Non-plain objects are copied as plain objects.
 * @param value - Any JSON-like value
 * @param maxLength - Maximum string length kept
 * @returns Truncated copy
 */
export function truncateValues(value: unknown, maxLength: number): unknown {
  if (typeof value === 'string') {
    if (value.length <= maxLength) return value;
    return `${value.slice(0, maxLength)}…[truncated ${value.length - maxLength} chars]`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => truncateValues(item, maxLength));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = truncateValues(item, maxLength);
    }
    return out;
  }
  return value;
}

/**
 * Deep-copies a value, replacing strings that hold JSON objects or arrays with
 * the parsed structure (recursively, so JSON nested inside decoded JSON is
 * decoded too). Strings that do not parse are kept as they are.
 * @param value - Any JSON-like value
 * @param depth - Remaining recursion depth (guards against cycles)
 * @returns Decoded copy
 */
export function decodeJsonStrings(value: unknown, depth = 10): unknown {
  if (depth <= 0) return value;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    const looksLikeJson =
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'));
    if (!looksLikeJson) return value;
    try {
      return decodeJsonStrings(JSON.parse(trimmed), depth - 1);
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) {
    return value.map((item) => decodeJsonStrings(item, depth - 1));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = decodeJsonStrings(item, depth - 1);
    }
    return out;
  }
  return value;
}

export type SqlKind = 'select' | 'insert' | 'update' | 'delete' | 'other';

/**
 * Classifies a SQL statement by its leading keyword.
 * @param sql - SQL text
 * @returns Statement kind
 */
export function classifySql(sql: string): SqlKind {
  const upper = sql.trim().replace(/^\(+/, '').toUpperCase();
  if (upper.startsWith('SELECT')) return 'select';
  if (upper.startsWith('INSERT')) return 'insert';
  if (upper.startsWith('UPDATE')) return 'update';
  if (upper.startsWith('DELETE')) return 'delete';
  return 'other';
}

/**
 * Extracts table names referenced by a SQL statement (FROM, JOIN, UPDATE, INTO,
 * TABLE clauses). Quotes are stripped and names are lower-cased; a
 * schema-qualified name yields both `schema.table` and `table`.
 * @param sql - SQL text
 * @returns Unique table names
 */
export function tablesOf(sql: string): string[] {
  const tables = new Set<string>();
  const pattern =
    /\b(?:from|join|update|into|table)\s+((?:[`"[]?[\w$]+[`"\]]?\.)?[`"[]?[\w$]+[`"\]]?)/gi;

  for (const match of sql.matchAll(pattern)) {
    const name = match[1].replace(/[`"[\]]/g, '').toLowerCase();
    tables.add(name);
    const dot = name.lastIndexOf('.');
    if (dot !== -1) tables.add(name.slice(dot + 1));
  }

  return [...tables];
}
