# Demo video script (5 minutes maximum, you record it)

Setup: `pnpm reset`, `pnpm serve`, browser at http://127.0.0.1:4173, terminal beside it. Rehearse once with a timer. If the local model is slow on camera, start with `--no-narrate`.

| Time | Show | Say |
|---|---|---|
| 0:00 | Dashboard header | "TrustChain decides purchase requests and audits its own reasoning. Data is synthetic." |
| 0:20 | Click **S1** | Approve. Point at the confidence breakdown and the cited rationale. "Every sentence cites its evidence." |
| 0:55 | Click **S2** | Reject on the budget policy. "A hard rule. The model cannot override it." |
| 1:20 | Click **S3** | Conflicting evidence. Click a citation to light up its node. "Delivery stats say on time, site notes say late. It shows the conflict instead of averaging it." |
| 2:00 | Click **S4** | Missing quotation. Show the missing-information penalty. "Missing data lowers confidence and escalates." |
| 2:30 | Click **S5** | Bank-detail change. Escalate. |
| 2:50 | Click **S6**, then press **late** | Show the error class, blamed evidence, vendor estimate moving. |
| 3:30 | Click **Follow-up order** | "Same vendor, next order: confidence is lower." |
| 4:00 | Terminal: `pnpm cli tamper-test` | "Edit one past decision and the chain breaks." |
| 4:25 | Open `docs/eval-report.md` | One sentence on rules vs static vs adaptive, quoting only numbers in the file. |
| 4:45 | Repo link on screen | "Built solo. Ideas from noodle, pstack, gstack and my ERP work, no code copied." |

Do not say anything the eval report does not support. If a scenario behaves differently from this script on the day, say what it did.
