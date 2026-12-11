export type JSONValue = null | boolean | number | string | JSONValue[] | { [key: string]: JSONValue };
export const JSON_BYTES = 1024 * 1024;
// Reject behavior-bearing objects before JSON.stringify can invoke their code.
export function canonical(value: unknown, maxBytes = JSON_BYTES, maxDepth = 64): string {
  const ancestors = new Set<object>();
  let budget = maxBytes; // independent bounded node budget; byte check is exact below.
  function visit(v: unknown, depth: number): string {
    if (depth > maxDepth) throw Error('JSON_DEPTH');
    if (--budget < 0) throw Error('JSON_SIZE');
    if (v === null) return 'null';
    if (typeof v === 'boolean') return String(v);
    if (typeof v === 'number') { if (!Number.isFinite(v)) throw Error('NON_JSON'); return JSON.stringify(v); }
    if (typeof v === 'string') {
      if (Buffer.byteLength(v) > maxBytes) throw Error('JSON_SIZE');
      return JSON.stringify(v);
    }
    if (typeof v !== 'object' || ancestors.has(v)) throw Error('NON_JSON');
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) throw Error('EXOTIC_JSON');
    if (Object.getOwnPropertySymbols(v).length) throw Error('NON_JSON');
    ancestors.add(v);
    const descriptors = Object.getOwnPropertyDescriptors(v);
    const keys = Object.keys(descriptors);
    if (keys.length > maxBytes) throw Error('JSON_SIZE');
    for (const key of keys) {
      const d = descriptors[key];
      if (!('value' in d) || key === 'toJSON') throw Error('BEHAVIOR_JSON');
    }
    let text: string;
    if (Array.isArray(v)) {
      if (keys.length !== v.length + 1) throw Error('SPARSE_OR_EXTRA_ARRAY');
      const parts: string[] = [];
      for (let i = 0; i < v.length; i++) {
        const d = descriptors[String(i)]; if (!d) throw Error('SPARSE_ARRAY');
        parts.push(visit(d.value, depth + 1));
      }
      text = '[' + parts.join(',') + ']';
    } else {
      const parts: string[] = [];
      for (const key of keys.sort()) {
        if (!descriptors[key].enumerable) throw Error('HIDDEN_JSON');
        parts.push(visit(key, depth + 1) + ':' + visit(descriptors[key].value, depth + 1));
      }
      text = '{' + parts.join(',') + '}';
    }
    ancestors.delete(v);
    if (Buffer.byteLength(text) > maxBytes) throw Error('JSON_SIZE');
    return text;
  }
  const text = visit(value, 0);
  if (Buffer.byteLength(text) > maxBytes) throw Error('JSON_SIZE');
  return text;
}
export function parseJSON(text: string, bytes = JSON_BYTES, depth = 64): JSONValue {
  if (Buffer.byteLength(text) > bytes) throw Error('JSON_SIZE');
  // Bound nesting before JSON.parse allocates the object tree.
  let nesting = 0, quoted = false, escaped = false;
  for (const c of text) {
    if (quoted) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === '[' || c === '{') { if (++nesting > depth + 1) throw Error('JSON_DEPTH'); }
    else if (c === ']' || c === '}') nesting--;
  }
  const value: unknown = JSON.parse(text); canonical(value, bytes, depth); return value as JSONValue;
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('EXPECTED_OBJECT');
  return value as Record<string, unknown>;
}
export function exact(value: Record<string, unknown>, required: string[], optional: string[] = []): void {
  for (const key of required) if (!Object.hasOwn(value, key)) throw Error('MISSING_FIELD:' + key);
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) throw Error('UNKNOWN_FIELD:' + key);
}
