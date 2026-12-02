// The two bounded jobs the language model does. Each has a deterministic
// fallback, and each output is validated before use; the model never decides
// the verdict, the risk or the confidence.
import type { LlmUsage, RationaleLine, VendorNote } from "../domain/types.js";
import { canonicalJson, sha256 } from "../domain/util.js";
import { extractNotesByRule, parseNoteSignals, type NoteExtraction } from "../evidence/notes.js";
import type { NarrationInput } from "../engine/narrate.js";
import type { LlmClient } from "./client.js";

const EXTRACT_SYSTEM = `You read short site notes about a supplier and label each one.
Return JSON: {"signals":[{"noteId":"...","subject":"vendor.delivery"|"vendor.quality","stance":"supports"|"opposes"|"neutral","strength":0..1}]}.
"opposes" means the note is a warning sign about buying from this supplier; "supports" means it is reassuring.
Delivery = timeliness, dispatch, stock, responsiveness. Quality = damage, defects, spec, certificates.
Hearsay about future problems (plant shutdown, staff leaving, stock shortage) is a delivery warning with strength 0.5.
Label only notes you are given. Output JSON only.`;

const cache = new Map<string, NoteExtraction>();

export async function extractNotes(llm: LlmClient | null, notes: VendorNote[]): Promise<{ extraction: NoteExtraction; usage: LlmUsage | null }> {
  if (!llm || notes.length === 0) return { extraction: extractNotesByRule(notes), usage: null };
  const key = sha256(llm.model + canonicalJson(notes.map((n) => [n.id, n.text])));
  const hit = cache.get(key);
  if (hit) return { extraction: hit, usage: null };
  const user = JSON.stringify({ notes: notes.map((n) => ({ noteId: n.id, date: n.date, text: n.text })) });
  const { json, usage } = await llm.chatJson("extract-notes", EXTRACT_SYSTEM, user);
  const signals = json === null ? null : parseNoteSignals(json, new Set(notes.map((n) => n.id)));
  if (!signals) return { extraction: extractNotesByRule(notes), usage: { ...usage, ok: false, error: usage.error ?? "output did not match the schema; used rule extractor" } };
  const extraction: NoteExtraction = { extractor: `llm:${llm.model}`, signals };
  cache.set(key, extraction);
  return { extraction, usage };
}

const NARRATE_SYSTEM = `You explain a purchase-approval decision to a finance manager in plain English.
You are given the verdict and a list of evidence items, each with an id and a claim.
Write 3 to 6 short lines. Every line must cite the ids of the evidence it relies on.
Use only facts and numbers that appear in the cited claims or in the verdict summary. Do not invent numbers.
Return JSON: {"lines":[{"text":"...","cites":["ev:..."]}]}`;

export async function narrateWithLlm(llm: LlmClient, n: NarrationInput, fallback: RationaleLine[]): Promise<{ lines: RationaleLine[]; usage: LlmUsage; usedModel: boolean }> {
  const user = JSON.stringify({
    verdict: n.verdict,
    summary: fallback[0]?.text,
    failedPolicies: n.policies.filter((p) => !p.passed).map((p) => ({ id: p.policyId, detail: p.detail, cites: p.evidenceIds })),
    conflicts: n.conflicts.map((c) => c.summary),
    missing: n.missing.map((m) => m.field),
    evidence: n.evidence.filter((e) => e.stance !== "neutral").map((e) => ({ id: e.id, stance: e.stance, claim: e.claim })),
  });
  const { json, usage } = await llm.chatJson("narrate", NARRATE_SYSTEM, user);
  const raw = json && typeof json === "object" ? (json as { lines?: unknown }).lines : null;
  if (!Array.isArray(raw)) return { lines: fallback, usage: { ...usage, ok: false, error: usage.error ?? "no lines array" }, usedModel: false };
  const lines: RationaleLine[] = [];
  for (const l of raw) {
    if (!l || typeof l !== "object") continue;
    const text = String((l as { text?: unknown }).text ?? "").trim();
    const cites = Array.isArray((l as { cites?: unknown }).cites) ? ((l as { cites: unknown[] }).cites.map(String)) : [];
    if (text) lines.push({ text, cites });
  }
  if (!lines.length) return { lines: fallback, usage: { ...usage, ok: false, error: "empty lines" }, usedModel: false };
  // The first line always states the verdict exactly as the engine decided it.
  return { lines: [fallback[0]!, ...lines], usage, usedModel: true };
}
