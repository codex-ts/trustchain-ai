// Conflicts: two pieces of credible evidence about the same thing that point
// opposite ways. "Deliveries were 95% on time" next to "three site notes say
// the last trucks were late" is a conflict a person should see, not average away.
import type { Conflict, Evidence, EvidenceSubject } from "../domain/types.js";

const GROUPS: { name: EvidenceSubject; members: EvidenceSubject[] }[] = [
  // The track record is derived from the same deliveries, so it is not an
  // independent witness and does not take part in conflicts.
  { name: "vendor.delivery", members: ["vendor.delivery"] },
  { name: "vendor.quality", members: ["vendor.quality"] },
  { name: "vendor.identity", members: ["vendor.identity"] },
  { name: "budget", members: ["budget", "contract"] },
  { name: "price", members: ["price"] },
];

export const CONFLICT_MIN_STRENGTH = 0.3;

export function detectConflicts(evidence: Evidence[]): Conflict[] {
  const out: Conflict[] = [];
  for (const g of GROUPS) {
    const inGroup = evidence.filter((e) => g.members.includes(e.subject) && e.strength >= CONFLICT_MIN_STRENGTH);
    const sup = inGroup.filter((e) => e.stance === "supports");
    const opp = inGroup.filter((e) => e.stance === "opposes");
    if (!sup.length || !opp.length) continue;
    // A track-record item only counts when the group's own subject is also on one side.
    const own = (xs: Evidence[]) => xs.some((e) => e.subject === g.name);
    if (!own(sup) && !own(opp)) continue;
    out.push({
      subject: g.name,
      supporting: sup.map((e) => e.id),
      opposing: opp.map((e) => e.id),
      summary: `On ${g.name.replace("vendor.", "vendor ")}: "${sup[0]!.claim}" conflicts with "${opp[0]!.claim}"`,
    });
  }
  return out;
}

export function conflictPenalty(conflicts: Conflict[], evidence: Evidence[]): number {
  let p = 0;
  for (const c of conflicts) {
    const s = (ids: string[]) => Math.max(...ids.map((id) => evidence.find((e) => e.id === id)?.strength ?? 0));
    p += 0.18 * Math.min(s(c.supporting), s(c.opposing)) + 0.04;
  }
  return Math.min(0.4, p);
}
