# TrustChain AI

A self-auditing purchase-approval engine for ERP-style data. It decides **approve, reject or escalate**, shows the evidence behind the decision as a graph, says how confident it is and why, checks its own explanation before releasing it, writes every decision to a tamper-evident log, and learns from what actually happens afterwards.

Built for SNH'26, AI track, challenge 05. **All data is synthetic**: a generated ERP world with a hidden outcome process, so the engine never sees the truth it is graded against.

## The six required outputs

| # | Output | Where it lives | Proven by | See it in the demo |
|---|---|---|---|---|
| 1 | Decision engine | `src/engine/decide.ts`, `src/policy/` | `tests/engine.test.ts` (decision engine) | S1 approve, S2 reject |
| 2 | Evidence graph | `src/evidence/collect.ts`, `src/engine/conflicts.ts`, `public/index.html` | `tests/engine.test.ts` (evidence graph) | S3 conflicting evidence |
| 3 | Confidence mechanism | `src/engine/confidence.ts` | `tests/engine.test.ts` (confidence) | S4 missing quotation |
| 4 | Audit trail | `src/engine/audit.ts`, `src/trace/ledger.ts` | `tests/ledger.test.ts`, `tests/engine.test.ts` | `pnpm cli tamper-test` |
| 5 | Outcome feedback | `src/feedback/outcome.ts` | `tests/engine.test.ts` (feedback) | S6 then the follow-up order |
| 6 | Error attribution | `attribute()` in `src/feedback/outcome.ts` | `tests/engine.test.ts` (feedback) | S6 outcome: late |

## How a decision is made

1. **Read notes.** Site-staff notes become structured signals. A language model (hosted or local) does this when available; keyword rules are the fallback.
2. **Gather evidence.** Each fact (delivery record, price benchmark, budget, vendor track record, note signal) becomes an evidence item with a stance, a strength and a provenance hash of the exact records read.
3. **Check policies.** A JSON policy pack (`policies/default.json`, P1 to P8) holds hard rules. A failed *block* rule rejects; a failed *escalate* rule sends it to a person. The model cannot override either.
4. **Score risk.** A hand-written logistic regression gives a bad-outcome probability and per-feature contributions, so every number is explainable.
5. **Confidence.** `(0.55 + 0.45·margin − calibration uncertainty − missing info − conflict) × (0.7 + 0.3·source reliability)`. Below 60% the answer becomes ESCALATE.
6. **Self-audit.** Six checks run on the finished decision: A1 every claim cites evidence, A2 every number is grounded in cited evidence, A3 verdict agrees with policies, A4 confidence recomputes, A5 provenance hashes re-verify against the data, A6 feature values trace to evidence. Any failure downgrades the verdict to ESCALATE.
7. **Ledger.** The decision is appended to a hash-chained log. Editing any past entry breaks `pnpm verify`.
8. **Feedback.** When an outcome is recorded, the engine attributes the error (correct, over-cautious, policy-gap, missing-information, model-underweighted, evidence-misled), updates the vendor track record and the reliability of the sources that misled it, and nudges the model.

The language model only reads notes and writes the explanation. It never produces the verdict. If its explanation fails the self-audit, the deterministic template is used instead and the rejection is logged.

## Run it

```
pnpm install
pnpm demo --no-llm      # all six scenarios in the terminal, no model needed
pnpm demo               # same, using a local model if Ollama is running
pnpm serve              # dashboard at http://127.0.0.1:4173
pnpm eval               # rules vs static vs adaptive over 5 seeds -> docs/eval-report.md
pnpm test               # unit and end-to-end tests
pnpm verify             # check the ledger's hash chain
```

Optional local model (free): install Ollama and `ollama pull qwen2.5:3b`. Any OpenAI-compatible endpoint also works through `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`. `TRUSTCHAIN_LLM=off` disables it.

## Evaluation

`pnpm eval` replays the held-out test period day by day with only what was knowable on each date and compares a rules-only baseline, the frozen model, and the model with outcome feedback. Results, with spread over five seeds, are written to `docs/eval-report.md`.

Mean over five seeds, synthetic data (full table with spread: `docs/eval-report.md`):

| Metric | Rules only | Static model | Adaptive |
|---|---|---|---|
| Bad-approval rate | 21.5% | 11.8% | 11.7% |
| Bad requests not auto-approved | 46.8% | 87.2% | 87.3% |
| Good requests auto-approved | 75.9% | 36.3% | 38.5% |
| Escalation rate | 19.9% | 58.9% | 57.4% |

The model roughly halves bad approvals against rules alone, and pays for it by sending far more requests to a person. Outcome feedback did not measurably beat the static model in this test.

## Honest limits

- **Synthetic data.** We generated the world, so absolute accuracy says nothing about real ERPs. The comparisons between systems under the same conditions are what carry over.
- **Selection bias.** Outcomes are only known for purchases that went ahead. The engine cannot learn from requests it rejected.
- **Small drift sample.** The drift-window metric covers a handful of requests; read its spread.
- **Self-audit scope.** It proves the explanation is grounded in the evidence the engine used. It does not prove the evidence itself is true.
- **Local only.** The dashboard binds to 127.0.0.1 and has no authentication.

## Inspirations and third-party material

Ideas only; no code was copied from any of these.

- **noodle** (MIT, poteto): an append-only event log kept separate from state, and behaviour held as data. Used for `.trustchain/events.ndjson` and the JSON policy pack.
- **pstack** (MIT, backnotprop): boundary discipline and "explain the number". Used in policy and input validation at the edges and per-feature contributions.
- **gstack** (MIT, garrytan): a second-chair review before shipping. Used as the self-audit pass.
- **The author's own ERP work:** the split between suggesting and deciding, keeping business logic pure, evaluating against simple baselines, and enriching audit records. No ERP code or data is included.

No vendor SDKs are used. Runtime: Node 24, TypeScript, `tsx`, `vitest`.
