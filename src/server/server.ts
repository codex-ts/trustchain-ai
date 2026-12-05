// Local dashboard server. Plain node:http, no framework. Everything goes through
// the same TrustChain class as the CLI, so the web UI and the terminal cannot
// disagree. Binds to 127.0.0.1 only: this is a demo, not a deployed service.
import { readFileSync, existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { TrustChain, type OpenOptions } from "../app.js";
import { requestTotal } from "../domain/util.js";

const PUBLIC_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "public");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };

function send(res: ServerResponse, status: number, body: unknown, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64_000) throw new Error("request body too large");
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

export async function serve(port: number, opts: OpenOptions = {}) {
  const tc = await TrustChain.open(opts);

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    try {
      // Local-only guard: blocks DNS rebinding (wrong Host) and cross-site
      // requests from other pages in the user's browser (foreign Origin, or a
      // POST that is not JSON, which a plain cross-site form cannot send).
      const own = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
      if (!own.has(req.headers.host ?? "")) return send(res, 403, { error: "bad host" });
      const origin = req.headers.origin;
      if (origin && !own.has(origin.replace(/^https?:\/\//, ""))) return send(res, 403, { error: "bad origin" });
      if (req.method === "POST" && !(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: "JSON only" });
      if (req.method === "GET" && path === "/api/status") {
        const v = tc.verify();
        const m = tc.state.model;
        return send(res, 200, {
          llm: tc.llm ? { provider: tc.llm.provider, model: tc.llm.model, narrate: tc.llmNarrate } : null,
          model: { name: m.name, version: m.version, trainN: m.trainN, trainMs: m.trainMs, weights: m.weights },
          outcomesSeen: tc.state.outcomesSeen,
          ledger: v,
          data: "synthetic",
        });
      }
      if (req.method === "GET" && path === "/api/scenarios") {
        return send(res, 200, tc.scenarios.map((s) => ({ id: s.id, title: s.title, shows: s.shows, total: requestTotal(s.request.items), vendorId: s.request.vendorId, request: s.request })));
      }
      if (req.method === "GET" && path === "/api/decisions") {
        const outcomes = tc.outcomes();
        return send(res, 200, tc.decisions().map((d) => ({ ...d, outcome: outcomes.find((o) => o.decisionId === d.decisionId) ?? null })).reverse());
      }
      if (req.method === "GET" && path === "/api/ledger") return send(res, 200, { verify: tc.verify(), entries: tc.ledger().map((e) => ({ seq: e.seq, type: e.type, at: e.at, prevHash: e.prevHash, hash: e.hash })) });
      if (req.method === "POST" && path === "/api/decide") {
        const body = await readJson(req);
        const request = body.scenario === "follow-up" ? tc.followUpRequest() : tc.scenario(String(body.scenario ?? "")).request;
        return send(res, 200, await tc.decide(request));
      }
      if (req.method === "POST" && path === "/api/outcome") {
        const body = await readJson(req);
        return send(res, 200, tc.recordOutcome(String(body.decisionId ?? ""), String(body.kind ?? ""), String(body.note ?? "")));
      }
      if (req.method === "POST" && path === "/api/reset") {
        // Resets the demo only: retrains from the synthetic history on next open.
        return send(res, 200, { ok: true, note: "Stop the server, run `pnpm reset`, then start it again to retrain." });
      }
      if (req.method === "GET") {
        const rel = path === "/" ? "index.html" : path.slice(1);
        const file = normalize(join(PUBLIC_DIR, rel));
        if (file.startsWith(PUBLIC_DIR) && existsSync(file)) return send(res, 200, readFileSync(file), TYPES[extname(file)] ?? "application/octet-stream");
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      return send(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  };

  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((ok) => server.listen(port, "127.0.0.1", ok));
  console.log(`TrustChain dashboard: http://127.0.0.1:${port}  (llm: ${tc.llm ? tc.llm.model : "off"})`);
}
