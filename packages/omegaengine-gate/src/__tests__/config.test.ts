import { describe, expect, it } from "vitest";
import { loadOmegaEngineGateConfig } from "../config.js";

describe("loadOmegaEngineGateConfig", () => {
  it("reads the URL, default key, per-agent keys and timeout", () => {
    const loaded = loadOmegaEngineGateConfig({
      OMEGAENGINE_URL: "https://omegaengine.ai/",
      OMEGAENGINE_API_KEY: "omega_live_default",
      OMEGAENGINE_AGENT_KEYS: JSON.stringify({ "agent-1": "omega_live_agent_1" }),
      OMEGAENGINE_TIMEOUT_MS: "4000",
    });

    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.config.baseUrl.origin).toBe("https://omegaengine.ai");
    expect(loaded.config.defaultApiKey).toBe("omega_live_default");
    expect(loaded.config.agentApiKeys).toEqual({ "agent-1": "omega_live_agent_1" });
    expect(loaded.config.timeoutMs).toBe(4000);
    expect(loaded.config.requestReceipt).toBe(true);
  });

  it("defaults the timeout to 10 seconds", () => {
    const loaded = loadOmegaEngineGateConfig({
      OMEGAENGINE_URL: "http://localhost:3000",
      OMEGAENGINE_API_KEY: "k",
    });
    expect(loaded.ok && loaded.config.timeoutMs).toBe(10_000);
  });

  it.each(["http://localhost:3000", "http://127.0.0.1:3300", "http://[::1]:3000", "https://staging.example.com"])(
    "accepts %s",
    (url) => {
      expect(loadOmegaEngineGateConfig({ OMEGAENGINE_URL: url, OMEGAENGINE_API_KEY: "k" }).ok).toBe(true);
    },
  );

  it.each([
    ["no URL", { OMEGAENGINE_API_KEY: "k" }, "OMEGAENGINE_URL"],
    ["a URL that does not parse", { OMEGAENGINE_URL: "not a url", OMEGAENGINE_API_KEY: "k" }, "OMEGAENGINE_URL"],
    ["plain http to a remote host (the key would travel in clear text)", { OMEGAENGINE_URL: "http://omegaengine.ai", OMEGAENGINE_API_KEY: "k" }, "https"],
    ["a non-http scheme", { OMEGAENGINE_URL: "file:///etc/passwd", OMEGAENGINE_API_KEY: "k" }, "https"],
    ["no key at all", { OMEGAENGINE_URL: "https://omegaengine.ai" }, "OMEGAENGINE_API_KEY"],
    ["per-agent keys that are not JSON", { OMEGAENGINE_URL: "https://omegaengine.ai", OMEGAENGINE_AGENT_KEYS: "{oops" }, "OMEGAENGINE_AGENT_KEYS"],
    ["per-agent keys that are not strings", { OMEGAENGINE_URL: "https://omegaengine.ai", OMEGAENGINE_AGENT_KEYS: "{\"a\":1}" }, "OMEGAENGINE_AGENT_KEYS"],
    ["a timeout of zero", { OMEGAENGINE_URL: "https://omegaengine.ai", OMEGAENGINE_API_KEY: "k", OMEGAENGINE_TIMEOUT_MS: "0" }, "OMEGAENGINE_TIMEOUT_MS"],
    ["a timeout that is not a number", { OMEGAENGINE_URL: "https://omegaengine.ai", OMEGAENGINE_API_KEY: "k", OMEGAENGINE_TIMEOUT_MS: "soon" }, "OMEGAENGINE_TIMEOUT_MS"],
    ["a timeout over a minute", { OMEGAENGINE_URL: "https://omegaengine.ai", OMEGAENGINE_API_KEY: "k", OMEGAENGINE_TIMEOUT_MS: "60001" }, "OMEGAENGINE_TIMEOUT_MS"],
  ])("refuses %s", (_label, env, mentions) => {
    const loaded = loadOmegaEngineGateConfig(env as Record<string, string>);
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.error).toContain(mentions);
  });
});
