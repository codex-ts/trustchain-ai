// The audit trail: an append-only, hash-chained NDJSON ledger. Each entry's
// hash covers its content and the previous entry's hash, so editing or
// deleting any past decision breaks every hash after it, and `verify` names
// the first broken entry. (Append-only NDJSON log: the noodle event log idea.)
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { canonicalJson, sha256 } from "../domain/util.js";

export type EntryType = "decision" | "outcome" | "model-update";

export interface LedgerEntry<T = unknown> {
  seq: number;
  type: EntryType;
  at: string;
  payload: T;
  prevHash: string;
  hash: string;
}

export const GENESIS = "0".repeat(64);

export function entryHash(e: Omit<LedgerEntry, "hash">): string {
  return sha256(canonicalJson({ seq: e.seq, type: e.type, at: e.at, payload: e.payload, prevHash: e.prevHash }));
}

export function readLedger(path: string): LedgerEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as LedgerEntry);
}

export function append<T>(path: string, type: EntryType, payload: T, at = new Date().toISOString()): LedgerEntry<T> {
  const entries = readLedger(path);
  const last = entries[entries.length - 1];
  const partial = { seq: (last?.seq ?? 0) + 1, type, at, payload, prevHash: last?.hash ?? GENESIS };
  const entry: LedgerEntry<T> = { ...partial, hash: entryHash(partial) };
  appendFileSync(path, JSON.stringify(entry) + "\n");
  return entry;
}

export interface VerifyResult {
  ok: boolean;
  entries: number;
  brokenAt: number | null;
  reason: string;
}

export function verifyEntries(entries: LedgerEntry[]): VerifyResult {
  let prev = GENESIS;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.seq !== i + 1) return { ok: false, entries: entries.length, brokenAt: e.seq, reason: `entry ${i + 1} has sequence number ${e.seq}` };
    if (e.prevHash !== prev) return { ok: false, entries: entries.length, brokenAt: e.seq, reason: `entry ${e.seq} does not point at the previous entry's hash` };
    const h = entryHash(e);
    if (h !== e.hash) return { ok: false, entries: entries.length, brokenAt: e.seq, reason: `entry ${e.seq} content no longer matches its hash` };
    prev = e.hash;
  }
  return { ok: true, entries: entries.length, brokenAt: null, reason: `all ${entries.length} entries chain correctly` };
}

export function verifyLedger(path: string): VerifyResult {
  return verifyEntries(readLedger(path));
}

export function resetLedger(path: string): void {
  writeFileSync(path, "");
}
