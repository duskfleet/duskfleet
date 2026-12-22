/**
 * Endpoint accounts (issue #667): an account whose `base_url` is a local model server (Ollama's
 * Anthropic-compatible API). These probes read Ollama's own endpoints only, never a model: `doctor`
 * reports the server and its models, and a failed run probes the server once to tell "the server is
 * down" from any other failure (Claude Code does not fall back to the hosted API, and its message for
 * a refused connection was never captured, so it is never matched as text).
 */
import type { ExecutionRequest, ExecutionResult } from "./types.js";

/** How long one probe waits: the server is local, a second is plenty. */
export const ENDPOINT_PROBE_TIMEOUT_MS = 3000;

export interface EndpointProbe {
  /** The server answered `GET <base_url>/api/version` with a 2xx. */
  up: boolean;
  /** The server sent an HTTP response, whatever its status: a proxy may have no `/api/version`. */
  responded: boolean;
  /** The version it reported, when it did. */
  version: string | null;
  /** Why it is not up: the network error or the HTTP status. Null when up. */
  error: string | null;
}

async function getJson(
  url: string,
  timeoutMs: number,
): Promise<{ ok: true; body: unknown } | { ok: false; responded: boolean; error: string }> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, responded: true, error: `HTTP ${res.status}` };
    return { ok: true, body: await res.json().catch(() => null) };
  } catch (err) {
    const cause = err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : "";
    return { ok: false, responded: false, error: `${err instanceof Error ? err.message : String(err)}${cause}` };
  }
}

/** Whether the server at `baseUrl` answers (`GET /api/version`). Never throws. */
export async function probeEndpoint(baseUrl: string, timeoutMs = ENDPOINT_PROBE_TIMEOUT_MS): Promise<EndpointProbe> {
  const r = await getJson(`${baseUrl}/api/version`, timeoutMs);
  if (!r.ok) return { up: false, responded: r.responded, version: null, error: r.error };
  const v = (r.body as { version?: unknown } | null)?.version;
  return { up: true, responded: true, version: typeof v === "string" ? v : null, error: null };
}

/**
 * The model names the server has (`GET /api/tags`), or null when it did not answer. Both the full
 * name (`qwen3.5:latest`) and, for `:latest`, the bare one (`qwen3.5`) are returned, as Ollama
 * accepts either.
 */
export async function endpointModels(baseUrl: string, timeoutMs = ENDPOINT_PROBE_TIMEOUT_MS): Promise<string[] | null> {
  const r = await getJson(`${baseUrl}/api/tags`, timeoutMs);
  if (!r.ok) return null;
  const models = (r.body as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return [];
  const names = new Set<string>();
  for (const m of models) {
    const name = (m as { name?: unknown; model?: unknown } | null)?.name ?? (m as { model?: unknown } | null)?.model;
    if (typeof name !== "string") continue;
    names.add(name);
    if (name.endsWith(":latest")) names.add(name.slice(0, -":latest".length));
  }
  return [...names];
}

/**
 * A failed run on an endpoint account whose server does not answer now: the failure becomes
 * `endpoint_unreachable`, naming the account and the URL. Any HTTP response is an answer, an error
 * status included; only a network error or a timeout is not. When it answers, a `provider_quota`
 * reading becomes `transient_upstream`: a local server has no account limit, only a busy moment, and
 * a quota code would hold back the hosted schedules. Any other run is returned as it is.
 */
export async function withEndpointFailure(
  result: ExecutionResult,
  endpoint: ExecutionRequest["endpoint"],
  probe: (baseUrl: string) => Promise<EndpointProbe> = probeEndpoint,
): Promise<ExecutionResult> {
  if (!endpoint || result.outcome !== "failed") return result;
  const { responded } = await probe(endpoint.baseUrl);
  if (responded)
    return result.failure?.code === "provider_quota"
      ? { ...result, failure: { code: "transient_upstream", family: "transient", detail: null } }
      : result;
  return {
    ...result,
    failure: {
      code: "endpoint_unreachable",
      family: "setup",
      detail: { account: endpoint.account, baseUrl: endpoint.baseUrl },
    },
  };
}
