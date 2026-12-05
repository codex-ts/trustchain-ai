// One provider adapter: any OpenAI-compatible chat endpoint, over plain
// fetch (no vendor SDK). That covers a local Ollama server (the free default),
// Groq, OpenRouter, Gemini's compatible endpoint and OpenAI itself.
//
// Config (environment):
//   TRUSTCHAIN_LLM   off | auto (default auto: use LLM_BASE_URL, else a local Ollama if running)
//   LLM_BASE_URL     e.g. http://127.0.0.1:11434/v1
//   LLM_MODEL        e.g. qwen2.5:3b
//   LLM_API_KEY      only for hosted providers
import type { LlmUsage } from "../domain/types.js";

export interface LlmClient {
  provider: string;
  model: string;
  chatJson(task: string, system: string, user: string): Promise<{ json: unknown | null; usage: LlmUsage }>;
}

const OLLAMA = "http://127.0.0.1:11434/v1";
export const DEFAULT_LOCAL_MODEL = "qwen2.5:3b";

export async function resolveLlm(env: Record<string, string | undefined> = process.env): Promise<LlmClient | null> {
  const mode = (env.TRUSTCHAIN_LLM ?? "auto").toLowerCase();
  if (mode === "off") return null;
  const model = env.LLM_MODEL ?? DEFAULT_LOCAL_MODEL;
  if (env.LLM_BASE_URL) return openAiCompatible(env.LLM_BASE_URL, model, env.LLM_API_KEY);
  try {
    const res = await fetch(`${OLLAMA}/models`, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { id: string }[] };
    if (!body.data?.some((m) => m.id === model)) return null;
    return openAiCompatible(OLLAMA, model, undefined);
  } catch {
    return null;
  }
}

export function openAiCompatible(baseUrl: string, model: string, apiKey: string | undefined): LlmClient {
  const provider = baseUrl.includes("11434") ? "ollama" : new URL(baseUrl).hostname;
  // OpenCode Go rejects requests without a session id (400 MissingSessionID).
  const sessionHeader: Record<string, string> = provider.endsWith("opencode.ai") ? { "x-opencode-session": crypto.randomUUID() } : {};
  return {
    provider,
    model,
    async chatJson(task, system, user) {
      const t0 = performance.now();
      const usage: LlmUsage = { provider, model, task, promptTokens: 0, completionTokens: 0, latencyMs: 0, ok: false };
      try {
        const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", ...sessionHeader, ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({
            model,
            temperature: 0,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          }),
          signal: AbortSignal.timeout(60000),
        });
        usage.latencyMs = Math.round(performance.now() - t0);
        if (!res.ok) {
          usage.error = `HTTP ${res.status}`;
          return { json: null, usage };
        }
        const body = (await res.json()) as {
          choices?: { message?: { content?: string } }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        usage.promptTokens = body.usage?.prompt_tokens ?? 0;
        usage.completionTokens = body.usage?.completion_tokens ?? 0;
        const text = body.choices?.[0]?.message?.content ?? "";
        try {
          usage.ok = true;
          return { json: JSON.parse(text), usage };
        } catch {
          usage.ok = false;
          usage.error = "model returned text that is not JSON";
          return { json: null, usage };
        }
      } catch (e) {
        usage.latencyMs = Math.round(performance.now() - t0);
        usage.error = e instanceof Error ? e.message : String(e);
        return { json: null, usage };
      }
    },
  };
}
