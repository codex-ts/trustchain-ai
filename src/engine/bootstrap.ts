// Builds the starting LearnerState from history: replays every historical
// request with only what was known on its date (deliveries that had arrived,
// outcomes already known), computes its features exactly as the live engine
// would, and fits the risk model. No future data leaks into a past row.
import type { World } from "../domain/types.js";
import { gather } from "../evidence/collect.js";
import { extractNotesByRule } from "../evidence/notes.js";
import { worldAsOf, type GeneratedWorld, type LabelledRequest } from "../data/generate.js";
import type { PolicyPack } from "../policy/pack.js";
import { predict, train, type Row } from "./model.js";
import { addOutcome, bandIndex, emptyWeights, type BetaCount, type LearnerState } from "./state.js";
import { NOTES_WINDOW_DAYS } from "../evidence/collect.js";
import { daysBetween } from "../domain/util.js";

export function blankState(priorBadRate: number): LearnerState {
  return {
    schema: "trustchain.state/v1",
    model: { name: "untrained", version: 0, weights: emptyWeights(), bias: 0, mean: emptyWeights(), std: emptyWeights(), trainedAt: "", trainMs: 0, trainN: 0, trainEpochs: 0 },
    platt: { a: 1, b: 0 },
    bands: Array.from({ length: 10 }, () => ({ alpha: 0, beta: 0 })),
    vendors: {},
    sources: {},
    priorBadRate,
    outcomesSeen: 0,
  };
}

/** When each request's outcome became known: the day its delivery arrived. */
export function knownOn(full: World, requestId: string): string {
  return full.deliveries.find((d) => d.poId === requestId)?.delivered ?? "9999-12-31";
}

export function featureRows(full: World, labelled: LabelledRequest[], pack: PolicyPack, priorBadRate: number, seedCounts: Record<string, BetaCount> = {}): Row[] {
  const rows: Row[] = [];
  const state = blankState(priorBadRate);
  state.vendors = JSON.parse(JSON.stringify(seedCounts));
  const pending = labelled.map((l) => ({ l, known: knownOn(full, l.request.id) })).sort((a, b) => (a.known < b.known ? -1 : 1));
  let p = 0;
  for (const item of labelled) {
    const date = item.request.date;
    while (p < pending.length && pending[p]!.known < date) {
      const done = pending[p]!;
      const v = done.l.request.vendorId;
      state.vendors[v] = addOutcome(state.vendors[v], done.known, done.l.outcome !== "good");
      p++;
    }
    const world = worldAsOf(full, date);
    const notes = world.notes.filter((n) => n.vendorId === item.request.vendorId && daysBetween(n.date, date) <= NOTES_WINDOW_DAYS);
    const g = gather(item.request, world, state, pack, extractNotesByRule(notes));
    rows.push({ x: g.features.values, y: item.outcome === "good" ? 0 : 1 });
  }
  return rows;
}

/** Vendor outcome counts known by `date`. */
export function countsKnownBy(full: World, labelled: LabelledRequest[], date: string): Record<string, BetaCount> {
  const out: Record<string, BetaCount> = {};
  const known = labelled
    .map((l) => ({ l, at: knownOn(full, l.request.id) }))
    .filter((x) => x.at < date)
    .sort((a, b) => (a.at < b.at ? -1 : 1));
  for (const { l, at } of known) out[l.request.vendorId] = addOutcome(out[l.request.vendorId], at, l.outcome !== "good");
  return out;
}

export interface BootstrapResult {
  state: LearnerState;
  rows: Row[];
}

export function bootstrap(gen: GeneratedWorld, pack: PolicyPack, trainUntil: string): BootstrapResult {
  const history = gen.history;
  const base = history.filter((h) => h.outcome !== "good").length / Math.max(1, history.length);
  const rows = featureRows(gen.full, history, pack, base);
  const model = train(rows);
  const state = blankState(base);
  state.model = model;
  // Seed the calibration bands with the training fit.
  for (const r of rows) {
    const band = state.bands[bandIndex(predict(model, r.x).risk)]!;
    if (r.y === 1) band.alpha += 1;
    else band.beta += 1;
  }
  state.vendors = countsKnownBy(gen.full, history, trainUntil);
  return { state, rows };
}
