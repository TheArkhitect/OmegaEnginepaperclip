import type { OmegaEngineGateConfig } from "./types.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type LoadedGateConfig =
  | { ok: true; config: OmegaEngineGateConfig }
  | { ok: false; error: string };

/**
 * Read the gate's settings from the environment.
 *
 * - `OMEGAENGINE_URL` (required): OmegaEngine's origin. `https://`, or
 *   `http://` only for localhost, so a key never crosses a network in clear.
 * - `OMEGAENGINE_API_KEY`: the key used when an agent has no key of its own.
 * - `OMEGAENGINE_AGENT_KEYS`: JSON object, Paperclip agent id -> that agent's
 *   own OmegaEngine key (one key per role, decision 0016).
 * - `OMEGAENGINE_TIMEOUT_MS`: how long to wait for a decision (default
 *   10000, at most 60000).
 *
 * There is no switch that turns the gate off. A missing or invalid setting
 * returns an error, and the caller builds a gate that blocks every dispatch.
 */
export function loadOmegaEngineGateConfig(env: Record<string, string | undefined>): LoadedGateConfig {
  const rawUrl = env.OMEGAENGINE_URL?.trim();
  if (!rawUrl) return { ok: false, error: "OMEGAENGINE_URL is not set" };

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "OMEGAENGINE_URL is not a valid URL" };
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname) || LOOPBACK_HOSTS.has(`[${parsed.hostname}]`);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    return {
      ok: false,
      error: "OMEGAENGINE_URL must use https (plain http is allowed only for localhost)",
    };
  }
  const baseUrl = new URL(parsed.origin);

  const defaultApiKey = env.OMEGAENGINE_API_KEY?.trim() || null;

  let agentApiKeys: Record<string, string> = {};
  const rawAgentKeys = env.OMEGAENGINE_AGENT_KEYS?.trim();
  if (rawAgentKeys) {
    let value: unknown;
    try {
      value = JSON.parse(rawAgentKeys);
    } catch {
      return { ok: false, error: "OMEGAENGINE_AGENT_KEYS is not valid JSON" };
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false, error: "OMEGAENGINE_AGENT_KEYS must be a JSON object of agent id to key" };
    }
    for (const [agentId, key] of Object.entries(value)) {
      if (typeof key !== "string" || key.trim() === "" || agentId.trim() === "") {
        return { ok: false, error: "OMEGAENGINE_AGENT_KEYS must map each agent id to a non-empty key string" };
      }
    }
    agentApiKeys = Object.fromEntries(
      Object.entries(value as Record<string, string>).map(([agentId, key]) => [agentId.trim(), key.trim()]),
    );
  }

  if (!defaultApiKey && Object.keys(agentApiKeys).length === 0) {
    return { ok: false, error: "Neither OMEGAENGINE_API_KEY nor OMEGAENGINE_AGENT_KEYS is set" };
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const rawTimeout = env.OMEGAENGINE_TIMEOUT_MS?.trim();
  if (rawTimeout) {
    const n = Number(rawTimeout);
    if (!Number.isInteger(n) || n < 1 || n > MAX_TIMEOUT_MS) {
      return { ok: false, error: `OMEGAENGINE_TIMEOUT_MS must be a whole number from 1 to ${MAX_TIMEOUT_MS}` };
    }
    timeoutMs = n;
  }

  return {
    ok: true,
    config: { baseUrl, defaultApiKey, agentApiKeys, timeoutMs, requestReceipt: true },
  };
}
