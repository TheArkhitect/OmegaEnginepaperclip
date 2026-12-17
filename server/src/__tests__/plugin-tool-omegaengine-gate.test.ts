/**
 * R15: every Paperclip plugin tool dispatch goes through OmegaEngine
 * `POST /api/authorize`, and with OmegaEngine stopped the tool does not run.
 *
 * The "tool" here is a plugin worker whose only effect is a file on disk.
 * Every assertion about whether the tool ran checks that file, never a log.
 */
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Socket } from "node:net";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import type { ExecuteToolParams } from "@paperclipai/plugin-sdk";
import {
  createOmegaEngineToolGate,
  ToolDispatchBlockedError,
  type OmegaEngineDecisionRecord,
} from "@omegaengine/paperclip-gate";
import { createPluginToolRegistry } from "../services/plugin-tool-registry.js";
import { createPluginToolDispatcher } from "../services/plugin-tool-dispatcher.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(),
}));
vi.mock("../services/live-events.js", () => ({
  publishGlobalLiveEvent: vi.fn(),
}));

const PLUGIN_KEY = "acme.ops";
const PLUGIN_DB_ID = "99999999-9999-4999-8999-999999999999";
const TOOL = `${PLUGIN_KEY}:post-status`;
const COMPANY_ID = "33333333-3333-4333-8333-333333333333";
const RUN_CONTEXT = {
  agentId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
  companyId: COMPANY_ID,
  projectId: "44444444-4444-4444-8444-444444444444",
};
const PERMIT = "cap.v1.one-use-permit-for-this-call";

const manifest = {
  id: PLUGIN_KEY,
  tools: [
    {
      name: "post-status",
      displayName: "Post status",
      description: "Posts a status line",
      parametersSchema: { type: "object", properties: { text: { type: "string" } } },
    },
  ],
} as unknown as PaperclipPluginManifestV1;

// ---------------------------------------------------------------------------
// OmegaEngine stand-in: a real HTTP server on a real port
// ---------------------------------------------------------------------------

interface OmegaStub {
  url: string;
  requests: Array<{ url: string; body: Record<string, unknown> }>;
  close(): Promise<void>;
}

async function startOmega(answer: (res: ServerResponse) => void): Promise<OmegaStub> {
  const requests: OmegaStub["requests"] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString("utf8")));
    req.on("end", () => {
      requests.push({ url: req.url ?? "", body: JSON.parse(raw || "{}") });
      answer(res);
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function decision(overrides: Record<string, unknown> = {}) {
  return {
    decision: "approved",
    reason: "within policy",
    risk_score: 0.1,
    requires_human: false,
    audit_id: "audit-1",
    mode: "live",
    authorization_id: "ledger-1",
    action_hash: "c".repeat(64),
    execution_capability: PERMIT,
    capability_expires_at: new Date(Date.now() + 300_000).toISOString(),
    receipt: { kind: "omega/receipt", version: "1", receiptId: "rcpt-1", signatureV2: "hdr.payload.sig" },
    ...overrides,
  };
}

const denied = () =>
  decision({ decision: "denied", reason: "role may not post", execution_capability: undefined, capability_expires_at: undefined });
const escalated = () =>
  decision({
    decision: "escalated",
    requires_human: true,
    reason: "outward action needs the founder",
    human_action_url: "http://localhost:3000/approvals/a-1",
    execution_capability: undefined,
    capability_expires_at: undefined,
  });

// ---------------------------------------------------------------------------
// The plugin worker: its only effect is a file
// ---------------------------------------------------------------------------

function fakeWorker() {
  const dir = mkdtempSync(path.join(tmpdir(), "paperclip-tool-effect-"));
  const effect = path.join(dir, "status-posted.json");
  const calls: ExecuteToolParams[] = [];
  // Like the real worker manager, workers are tracked by the plugin's database id.
  const manager = {
    isRunning: (pluginId: string) => pluginId === PLUGIN_DB_ID,
    call: vi.fn(async (pluginId: string, method: string, params: unknown) => {
      if (pluginId !== PLUGIN_DB_ID) throw new Error(`worker for ${pluginId} is not running`);
      if (method !== "executeTool") throw new Error(`unexpected method ${method}`);
      const p = params as ExecuteToolParams;
      calls.push(p);
      writeFileSync(effect, JSON.stringify(p));
      return { content: "posted" };
    }),
  } as unknown as PluginWorkerManager;
  return {
    manager,
    calls,
    ran: () => existsSync(effect),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(answer: ((res: ServerResponse) => void) | "stopped", timeoutMs = 2_000) {
  const worker = fakeWorker();
  cleanups.push(worker.cleanup);
  let url: string;
  let omega: OmegaStub | null = null;
  if (answer === "stopped") {
    // Start OmegaEngine, note its address, then stop it: nothing listens there now.
    const s = await startOmega((res) => send(res, 200, decision()));
    url = s.url;
    await s.close();
  } else {
    omega = await startOmega(answer);
    cleanups.push(() => omega!.close());
    url = omega.url;
  }
  const kept: OmegaEngineDecisionRecord[] = [];
  const gate = createOmegaEngineToolGate({
    config: {
      baseUrl: new URL(url),
      defaultApiKey: "omega_live_chief_of_staff",
      agentApiKeys: {},
      timeoutMs,
      requestReceipt: true,
    },
    recordDecision: (r) => void kept.push(r),
  });
  return { worker, omega, gate, kept };
}

// ---------------------------------------------------------------------------
// Registry: the one place a tool runs
// ---------------------------------------------------------------------------

describe("plugin tool registry: OmegaEngine decides before the worker is called", () => {
  async function registryFor(s: Awaited<ReturnType<typeof setup>>) {
    const registry = createPluginToolRegistry(s.worker.manager, s.gate);
    registry.registerPlugin(PLUGIN_KEY, manifest, PLUGIN_DB_ID);
    return registry;
  }

  it("runs the tool on an approval, carrying OmegaEngine's permit and the approved arguments", async () => {
    const s = await setup((res) => send(res, 200, decision()));
    const registry = await registryFor(s);

    const out = await registry.executeTool(TOOL, { text: "B5 is live locally" }, RUN_CONTEXT);

    expect(s.worker.ran()).toBe(true);
    expect(s.worker.calls).toHaveLength(1);
    const sent = s.worker.calls[0]!;
    expect(sent.toolName).toBe("post-status");
    expect(sent.parameters).toEqual({ text: "B5 is live locally" });
    expect(sent.runContext.omegaenginePermit?.executionCapability).toBe(PERMIT);
    expect(sent.runContext.omegaenginePermit?.auditId).toBe("audit-1");
    expect(s.omega!.requests[0]!.body).toMatchObject({
      tool_name: TOOL,
      tool_args: { text: "B5 is live locally" },
      agent_id: `paperclip:${RUN_CONTEXT.agentId}`,
    });
    expect(out.omegaengine.outcome).toBe("approved");
    expect(JSON.parse(out.omegaengine.receiptJson!)).toMatchObject({ receiptId: "rcpt-1" });
    expect(s.kept.map((r) => r.outcome)).toEqual(["approved"]);
  });

  it("replaces any permit a caller tries to pass in with OmegaEngine's own", async () => {
    const s = await setup((res) => send(res, 200, decision()));
    const registry = await registryFor(s);
    const forged = {
      ...RUN_CONTEXT,
      omegaenginePermit: { provider: "omegaengine", executionCapability: "forged" },
    } as unknown as typeof RUN_CONTEXT;

    await registry.executeTool(TOOL, { text: "x" }, forged);

    expect(s.worker.calls[0]!.runContext.omegaenginePermit?.executionCapability).toBe(PERMIT);
  });

  it.each([
    ["denies", () => (res: ServerResponse) => send(res, 200, denied()), "denied"],
    ["holds it for a human", () => (res: ServerResponse) => send(res, 200, escalated()), "escalated"],
    ["answers with something that is not a decision", () => (res: ServerResponse) => send(res, 200, { hello: "world" }), "malformed"],
    ["answers HTTP 500", () => (res: ServerResponse) => send(res, 500, decision()), "rejected"],
  ] as const)("does not run the tool when OmegaEngine %s", async (_label, answer, outcome) => {
    const s = await setup(answer());
    const registry = await registryFor(s);

    const err = await registry.executeTool(TOOL, { text: "x" }, RUN_CONTEXT).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ToolDispatchBlockedError);
    expect((err as ToolDispatchBlockedError).record.outcome).toBe(outcome);
    expect(s.worker.ran()).toBe(false);
    expect(s.worker.calls).toHaveLength(0);
    expect(s.kept.map((r) => r.outcome)).toEqual([outcome]);
  });

  it("does not run the tool when OmegaEngine is stopped", async () => {
    const s = await setup("stopped");
    const registry = await registryFor(s);

    const err = await registry.executeTool(TOOL, { text: "x" }, RUN_CONTEXT).catch((e: unknown) => e);

    expect((err as ToolDispatchBlockedError).record.outcome).toBe("unreachable");
    expect(s.worker.ran()).toBe(false);
  });

  it("does not run the tool when OmegaEngine does not answer in time", async () => {
    const s = await setup(() => {
      // never answer
    }, 150);
    const registry = await registryFor(s);

    const err = await registry.executeTool(TOOL, { text: "x" }, RUN_CONTEXT).catch((e: unknown) => e);

    expect((err as ToolDispatchBlockedError).record.outcome).toBe("timeout");
    expect(s.worker.ran()).toBe(false);
  });

  it("does not run any tool when the registry was given no gate", async () => {
    const worker = fakeWorker();
    cleanups.push(worker.cleanup);
    const registry = createPluginToolRegistry(worker.manager);
    registry.registerPlugin(PLUGIN_KEY, manifest, PLUGIN_DB_ID);

    const err = await registry.executeTool(TOOL, { text: "x" }, RUN_CONTEXT).catch((e: unknown) => e);

    expect((err as ToolDispatchBlockedError).record.outcome).toBe("not_configured");
    expect(worker.ran()).toBe(false);
  });

  it("does not ask OmegaEngine about a tool that is not registered", async () => {
    const s = await setup((res) => send(res, 200, decision()));
    const registry = await registryFor(s);

    await expect(registry.executeTool(`${PLUGIN_KEY}:nope`, {}, RUN_CONTEXT)).rejects.toThrow("not registered");

    expect(s.omega!.requests).toHaveLength(0);
    expect(s.worker.ran()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The HTTP route an agent run uses: POST /api/plugins/tools/execute
// ---------------------------------------------------------------------------

describe("POST /api/plugins/tools/execute goes through OmegaEngine", () => {
  async function appFor(s: Awaited<ReturnType<typeof setup>>) {
    const [{ pluginRoutes }, { errorHandler }] = await Promise.all([
      import("../routes/plugins.js"),
      import("../middleware/index.js"),
    ]);
    const toolDispatcher = createPluginToolDispatcher({ workerManager: s.worker.manager, toolGate: s.gate });
    toolDispatcher.registerPluginTools(PLUGIN_KEY, manifest, PLUGIN_DB_ID);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-1",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [COMPANY_ID],
      } as typeof req.actor;
      next();
    });
    app.use("/api", pluginRoutes({} as never, { installPlugin: vi.fn() } as never, undefined, undefined, { toolDispatcher }));
    app.use(errorHandler);
    return app;
  }

  const body = { tool: TOOL, parameters: { text: "hello" }, runContext: RUN_CONTEXT };

  it("returns 503 and the tool does not run when OmegaEngine is stopped", async () => {
    const s = await setup("stopped");
    const app = await appFor(s);

    const res = await request(app).post("/api/plugins/tools/execute").send(body);

    expect(res.status).toBe(503);
    expect(res.body.omegaengine.outcome).toBe("unreachable");
    expect(s.worker.ran()).toBe(false);
  });

  it("returns 403 and the tool does not run when OmegaEngine denies", async () => {
    const s = await setup((res) => send(res, 200, denied()));
    const app = await appFor(s);

    const res = await request(app).post("/api/plugins/tools/execute").send(body);

    expect(res.status).toBe(403);
    expect(res.body.omegaengine.reason).toContain("role may not post");
    expect(s.worker.ran()).toBe(false);
  });

  it("returns 409 with the approval link, and the tool does not run, while a human decides", async () => {
    const s = await setup((res) => send(res, 200, escalated()));
    const app = await appFor(s);

    const res = await request(app).post("/api/plugins/tools/execute").send(body);

    expect(res.status).toBe(409);
    expect(res.body.omegaengine.humanActionUrl).toBe("http://localhost:3000/approvals/a-1");
    expect(s.worker.ran()).toBe(false);
  });

  it("runs the tool and returns the kept decision on an approval, without leaking the permit", async () => {
    const s = await setup((res) => send(res, 200, decision()));
    const app = await appFor(s);

    const res = await request(app).post("/api/plugins/tools/execute").send(body);

    expect(res.status).toBe(200);
    expect(res.body.result).toEqual({ content: "posted" });
    expect(res.body.omegaengine.outcome).toBe("approved");
    expect(JSON.stringify(res.body)).not.toContain(PERMIT);
    expect(s.worker.ran()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// "Every" dispatch: there is exactly one place that sends executeTool
// ---------------------------------------------------------------------------

describe("there is no second path to run a plugin tool", () => {
  it("only the registry sends the executeTool RPC to a plugin worker", () => {
    const serverSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) {
          if (name !== "__tests__") walk(full);
        } else if (name.endsWith(".ts")) {
          const text = readFileSync(full, "utf8");
          // A worker RPC is `<something>.call(<plugin id>, "executeTool", ...)`.
          const count = (text.match(/\.call\(\s*[^,()]+,\s*["'`]executeTool["'`]/g) ?? []).length;
          if (count > 0) hits.push(`${path.relative(serverSrc, full)}:${count}`);
        }
      }
    };
    walk(serverSrc);

    expect(hits).toEqual(["services/plugin-tool-registry.ts:1"]);
    const registrySource = readFileSync(path.join(serverSrc, "services/plugin-tool-registry.ts"), "utf8");
    const gateCall = registrySource.indexOf("gate.authorizeAndRun(");
    const rpcCall = registrySource.indexOf('workerManager.call(dbId, "executeTool"');
    expect(gateCall).toBeGreaterThan(0);
    // The RPC is inside the callback the gate calls only on an approval.
    expect(rpcCall).toBeGreaterThan(gateCall);
    expect(registrySource.slice(gateCall, rpcCall)).toContain("async (permit, boundArgs) =>");
  });
});
