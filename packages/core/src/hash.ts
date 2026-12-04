/**
 * Cache-key helpers (contracts §2). Node-only (node:crypto) — import from
 * "@ripple/core" on the server; browser code imports "@ripple/core/schema".
 */
import { createHash } from "node:crypto";

/**
 * Deterministic JSON: object keys sorted by UTF-16 code unit order (Array.prototype.sort
 * default), no whitespace, `undefined` object members dropped, array order kept,
 * `undefined` array items become null (as JSON.stringify does). Throws on non-finite numbers,
 * bigint, functions, symbols and cycles so a bad input can never produce a silent cache key.
 */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();
  const walk = (v: unknown): string => {
    if (v === null) return "null";
    switch (typeof v) {
      case "string":
      case "boolean":
        return JSON.stringify(v);
      case "number":
        if (!Number.isFinite(v)) throw new TypeError(`canonicalJson: non-finite number ${v}`);
        return JSON.stringify(v);
      case "object": {
        if (seen.has(v as object)) throw new TypeError("canonicalJson: cycle");
        seen.add(v as object);
        let out: string;
        if (Array.isArray(v)) {
          out = "[" + v.map((x) => (x === undefined ? "null" : walk(x))).join(",") + "]";
        } else if (v instanceof Date) {
          out = JSON.stringify(v.toISOString());
        } else {
          const obj = v as Record<string, unknown>;
          const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
          out = "{" + keys.map((k) => JSON.stringify(k) + ":" + walk(obj[k])).join(",") + "}";
        }
        seen.delete(v as object);
        return out;
      }
      default:
        throw new TypeError(`canonicalJson: unsupported type ${typeof v}`);
    }
  };
  return walk(value);
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Asset cache key: sha256_hex(endpoint_id + "\n" + canonicalJson(input)). */
export function inputHash(endpointId: string, input: unknown): string {
  return sha256Hex(endpointId + "\n" + canonicalJson(input));
}
