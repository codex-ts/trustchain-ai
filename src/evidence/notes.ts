// Turning free-text site notes into signals. Two extractors share one shape:
// a deterministic keyword reader (always available) and an LLM reader
// (src/llm/extract.ts). The LLM's output is validated against this shape and
// falls back to the rule reader when it is missing or malformed.
import type { EvidenceSubject, Stance, VendorNote } from "../domain/types.js";

export interface NoteSignal {
  noteId: string;
  subject: Extract<EvidenceSubject, "vendor.delivery" | "vendor.quality">;
  stance: Stance;
  strength: number;
}

export interface NoteExtraction {
  extractor: string;
  signals: NoteSignal[];
}

const NEG_DELIVERY = /\b(late|delay|delayed|pushing|slip|partial|short|shutdown|unanswered|held up|after the promised)\b/i;
const NEG_QUALITY = /\b(damaged|failed|rejected|did not meet|defect|missing|return)\b/i;
const POS_DELIVERY = /\b(on schedule|early|on time|ahead)\b/i;
const POS_QUALITY = /\b(no issues|matched|quality checked|happy)\b/i;

export const RULE_EXTRACTOR = "rule:keywords-v1";

export function extractNotesByRule(notes: VendorNote[]): NoteExtraction {
  const signals: NoteSignal[] = [];
  for (const n of notes) {
    if (NEG_QUALITY.test(n.text)) signals.push({ noteId: n.id, subject: "vendor.quality", stance: "opposes", strength: 0.7 });
    else if (NEG_DELIVERY.test(n.text)) signals.push({ noteId: n.id, subject: "vendor.delivery", stance: "opposes", strength: 0.6 });
    else if (POS_QUALITY.test(n.text)) signals.push({ noteId: n.id, subject: "vendor.quality", stance: "supports", strength: 0.4 });
    else if (POS_DELIVERY.test(n.text)) signals.push({ noteId: n.id, subject: "vendor.delivery", stance: "supports", strength: 0.4 });
  }
  return { extractor: RULE_EXTRACTOR, signals };
}

/** Parse untrusted model output into signals; drops anything off-shape. */
export function parseNoteSignals(raw: unknown, knownNoteIds: Set<string>): NoteSignal[] | null {
  const arr = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { signals?: unknown }).signals) ? (raw as { signals: unknown[] }).signals : null;
  if (!arr) return null;
  const out: NoteSignal[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const noteId = String(o.noteId ?? o.id ?? "");
    const subject = o.subject;
    const stance = o.stance;
    const strength = Number(o.strength);
    if (!knownNoteIds.has(noteId)) continue;
    if (subject !== "vendor.delivery" && subject !== "vendor.quality") continue;
    if (stance !== "supports" && stance !== "opposes" && stance !== "neutral") continue;
    if (!Number.isFinite(strength)) continue;
    out.push({ noteId, subject, stance, strength: Math.min(1, Math.max(0, strength)) });
  }
  return out;
}
