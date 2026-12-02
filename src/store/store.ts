// Where the engine keeps things between runs: `.trustchain/` (git-ignored).
//   state.json      learned state (model, calibration, track records, source reliability)
//   ledger.ndjson   hash-chained audit trail of decisions and outcomes
//   events.ndjson   plain event log (decision.made, outcome.recorded, audit.failed ...)
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LearnerState } from "../engine/state.js";

export interface Store {
  dir: string;
  statePath: string;
  ledgerPath: string;
  eventsPath: string;
}

export function openStore(dir = join(process.cwd(), ".trustchain")): Store {
  mkdirSync(dir, { recursive: true });
  return { dir, statePath: join(dir, "state.json"), ledgerPath: join(dir, "ledger.ndjson"), eventsPath: join(dir, "events.ndjson") };
}

export function loadState(store: Store): LearnerState | null {
  if (!existsSync(store.statePath)) return null;
  const raw = JSON.parse(readFileSync(store.statePath, "utf8")) as LearnerState;
  if (raw.schema !== "trustchain.state/v1") throw new Error(`state file has schema ${String(raw.schema)}, expected trustchain.state/v1`);
  return raw;
}

export function saveState(store: Store, state: LearnerState): void {
  writeFileSync(store.statePath, JSON.stringify(state, null, 2));
}

export function emit(store: Store, type: string, payload: unknown): void {
  appendFileSync(store.eventsPath, JSON.stringify({ at: new Date().toISOString(), type, payload }) + "\n");
}

export function readEvents(store: Store, limit = 200): { at: string; type: string; payload: unknown }[] {
  if (!existsSync(store.eventsPath)) return [];
  const lines = readFileSync(store.eventsPath, "utf8").split("\n").filter((l) => l.trim());
  return lines.slice(-limit).map((l) => JSON.parse(l));
}
