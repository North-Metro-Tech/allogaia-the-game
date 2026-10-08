/**
 * Canonical JSON: keys sorted at every level (by UTF-16 code units), no
 * whitespace, strings and numbers written as `JSON.stringify` writes them.
 * For the data this codebase hashes and signs (schema-checked: finite
 * numbers, well-formed strings) that is RFC 8785 (JCS), so the same data
 * always gives the same bytes, here or in any other JCS implementation.
 */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}
