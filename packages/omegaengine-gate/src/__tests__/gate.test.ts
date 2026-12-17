import { afterEach, describe, expect, it } from "vitest";
import { createOmegaEngineToolGate, ToolDispatchBlockedError } from "../gate.js";
import type { OmegaEngineDecisionRecord, OmegaEngineGateConfig } from "../types.js";
import {
  approvedBody,
  createSideEffectTool,
  intent,
  json,
  startOmegaStub,
  type OmegaStub,
} from "./helpers.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function config(url: string, overrides: Partial<OmegaEngineGateConfig> = {}): OmegaEngineGateConfig {
  return {
    baseUrl: new URL(url),
    defaultApiKey: "omega_live_role_key",
    agentApiKeys: {},
    timeoutMs: 2_000,
    requestReceipt: true,
    ...overrides,
  };
}

async function stub(handler: Parameters<typeof startOmegaStub>[0]): Promise<OmegaStub> {
  const s = await startOmegaStub(handler);
  cleanups.push(() => s.close());
  return s;
}

function tool() {
  const t = createSideEffectTool();
  cleanups.push(t.cleanup);
  return t;
}

async function expectBlocked(
  promise: Promise<unknown>,
  outcome: OmegaEngineDecisionRecord["outcome"],
): Promise<ToolDispatchBlockedError> {
  const err = await promise.then(
    () => {
      throw new Error(`expected the dispatch to be blocked (${outcome}) but the tool ran`);
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ToolDispatchBlockedError);
  const blocked = err as ToolDispatchBlockedError;
  expect(blocked.record.outcome).toBe(outcome);
  expect(blocked.record.allowed).toBe(false);
  return blocked;
}

describe("allow: the tool runs once, with the permit, after the receipt is kept", () => {
  it("runs the tool on a live approval and carries the one-use permit", async () => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const t = tool();
    const kept: OmegaEngineDecisionRecord[] = [];
    let ranBeforeKept = false;
    const gate = createOmegaEngineToolGate({
      config: config(omega.url),
      recordDecision: (record) => {
        ranBeforeKept = t.ran();
        kept.push(record);
      },
    });

    const { result, record } = await gate.authorizeAndRun(intent, t.run);

    expect(result).toEqual({ ok: true });
    expect(t.ran()).toBe(true);
    const written = t.written();
    expect(written.permit.executionCapability).toBe("cap.v1.one-use-permit");
    expect(written.permit.provider).toBe("omegaengine");
    expect(written.permit.auditId).toBe("audit-123");
    expect(written.args).toEqual(intent.parameters);

    // The receipt was kept before the tool ran, and it is the signed one.
    expect(ranBeforeKept).toBe(false);
    expect(kept).toHaveLength(1);
    expect(record.outcome).toBe("approved");
    expect(record.allowed).toBe(true);
    expect(JSON.parse(record.receiptJson!)).toMatchObject({ receiptId: "r-1", signatureV2: "aaa.bbb.ccc" });
    // The permit itself is a bearer token: it never goes into the kept record.
    expect(JSON.stringify(kept[0])).not.toContain("cap.v1.one-use-permit");
  });

  it("asks OmegaEngine about the exact tool and arguments, with the role's key", async () => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const t = tool();
    const gate = createOmegaEngineToolGate({ config: config(omega.url) });

    await gate.authorizeAndRun(intent, t.run);

    expect(omega.requests).toHaveLength(1);
    const req = omega.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/api/authorize");
    expect(req.headers["x-api-key"]).toBe("omega_live_role_key");
    expect(typeof req.headers["idempotency-key"]).toBe("string");
    expect(req.body).toMatchObject({
      agent_id: `paperclip:${intent.context.agentId}`,
      tool_name: "acme.linear:create-issue",
      tool_args: intent.parameters,
      receipt: true,
      metadata: {
        source: "paperclip",
        paperclip: { ...intent.context, pluginKey: "acme.linear" },
      },
    });
  });

  it("uses the agent's own key when one is configured for it", async () => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const t = tool();
    const gate = createOmegaEngineToolGate({
      config: config(omega.url, {
        defaultApiKey: null,
        agentApiKeys: { [intent.context.agentId]: "omega_live_chief_of_staff" },
      }),
    });

    await gate.authorizeAndRun(intent, t.run);

    expect(omega.requests[0]!.headers["x-api-key"]).toBe("omega_live_chief_of_staff");
    expect(t.ran()).toBe(true);
  });

  it("hands the tool the arguments OmegaEngine saw, not a later-mutated object", async () => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const t = tool();
    const params: Record<string, unknown> = { title: "original" };
    const gate = createOmegaEngineToolGate({ config: config(omega.url) });

    await gate.authorizeAndRun({ ...intent, parameters: params }, async (permit, args) => {
      params.title = "swapped after approval";
      return t.run(permit, args);
    });

    expect(t.written().args).toEqual({ title: "original" });
    expect(omega.requests[0]!.body).toMatchObject({ tool_args: { title: "original" } });
  });

  it("lets a tool's own failure surface after an approval", async () => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const gate = createOmegaEngineToolGate({ config: config(omega.url) });

    await expect(
      gate.authorizeAndRun(intent, async () => {
        throw new Error("tool exploded");
      }),
    ).rejects.toThrow("tool exploded");
  });
});

describe("deny and hold: the tool does not run", () => {
  it("does not run the tool when OmegaEngine denies", async () => {
    const omega = await stub((_req, res) =>
      json(res, 200, approvedBody({
        decision: "denied",
        reason: "tool not allowed for this role",
        reason_code: "POLICY_DENIED",
        execution_capability: undefined,
        capability_expires_at: undefined,
      })),
    );
    const t = tool();
    const kept: OmegaEngineDecisionRecord[] = [];
    const gate = createOmegaEngineToolGate({ config: config(omega.url), recordDecision: (r) => void kept.push(r) });

    const err = await expectBlocked(gate.authorizeAndRun(intent, t.run), "denied");

    expect(t.ran()).toBe(false);
    expect(err.httpStatus).toBe(403);
    expect(err.record.reason).toContain("tool not allowed");
    expect(err.record.reasonCode).toBe("POLICY_DENIED");
    expect(kept.map((r) => r.outcome)).toEqual(["denied"]);
  });

  it("does not run the tool while a human approval is pending, and says where to approve", async () => {
    const omega = await stub((_req, res) =>
      json(res, 200, approvedBody({
        decision: "escalated",
        requires_human: true,
        reason: "outward action needs the founder",
        approval_id: "appr-9",
        human_action_url: "http://localhost:3000/approvals/appr-9",
        execution_capability: undefined,
        capability_expires_at: undefined,
      })),
    );
    const t = tool();
    const gate = createOmegaEngineToolGate({ config: config(omega.url) });

    const err = await expectBlocked(gate.authorizeAndRun(intent, t.run), "escalated");

    expect(t.ran()).toBe(false);
    expect(err.httpStatus).toBe(409);
    expect(err.record.humanActionUrl).toBe("http://localhost:3000/approvals/appr-9");
    expect(err.record.approvalId).toBe("appr-9");
  });

  it.each([
    ["a test-mode approval (no executable permit)", { mode: "test", execution_capability: undefined, capability_expires_at: undefined }],
    ["a test-mode approval that still carries a permit", { mode: "test" }],
    ["an approval with no mode", { mode: undefined }],
    ["an approval with no permit", { execution_capability: undefined }],
    ["an approval with an empty permit", { execution_capability: "" }],
    ["an approval whose permit has already expired", { capability_expires_at: new Date(Date.now() - 1_000).toISOString() }],
    ["an approval with no permit expiry", { capability_expires_at: undefined }],
    ["an approval that still requires a human", { requires_human: true }],
  ])("does not run the tool on %s", async (_label, overrides) => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody(overrides)));
    const t = tool();
    const gate = createOmegaEngineToolGate({ config: config(omega.url) });

    await expectBlocked(gate.authorizeAndRun(intent, t.run), "approved_without_permit");

    expect(t.ran()).toBe(false);
  });
});

describe("fail closed: no clear allow means the tool does not run", () => {
  it("does not run the tool when OmegaEngine is stopped (nothing listening)", async () => {
    const omega = await startOmegaStub((_req, res) => json(res, 200, approvedBody()));
    const url = omega.url;
    await omega.close(); // OmegaEngine is now stopped: the port refuses connections.
    const t = tool();
    const kept: OmegaEngineDecisionRecord[] = [];
    const gate = createOmegaEngineToolGate({ config: config(url), recordDecision: (r) => void kept.push(r) });

    const err = await expectBlocked(gate.authorizeAndRun(intent, t.run), "unreachable");

    expect(t.ran()).toBe(false);
    expect(err.httpStatus).toBe(503);
    expect(err.record.reason).toContain("ECONNREFUSED");
    expect(kept.map((r) => r.outcome)).toEqual(["unreachable"]);
  });

  it("does not run the tool when OmegaEngine does not answer in time", async () => {
    const omega = await stub(() => {
      // Never answer.
    });
    const t = tool();
    const gate = createOmegaEngineToolGate({ config: config(omega.url, { timeoutMs: 150 }) });

    const started = Date.now();
    await expectBlocked(gate.authorizeAndRun(intent, t.run), "timeout");

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(t.ran()).toBe(false);
  });

  it.each([
    ["a body that is not JSON", (res: import("node:http").ServerResponse) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>oops</html>");
    }],
    ["JSON with no decision", (res: import("node:http").ServerResponse) => json(res, 200, { ok: true })],
    ["an unknown decision", (res: import("node:http").ServerResponse) => json(res, 200, approvedBody({ decision: "maybe" }))],
    ["a decision of the wrong type", (res: import("node:http").ServerResponse) => json(res, 200, approvedBody({ decision: true }))],
    ["a JSON array", (res: import("node:http").ServerResponse) => json(res, 200, [approvedBody()])],
  ])("does not run the tool on a malformed answer: %s", async (_label, answer) => {
    const omega = await stub((_req, res) => answer(res));
    const t = tool();
    const gate = createOmegaEngineToolGate({ config: config(omega.url) });

    await expectBlocked(gate.authorizeAndRun(intent, t.run), "malformed");

    expect(t.ran()).toBe(false);
  });

  it.each([401, 402, 403, 429, 500, 503])(
    "does not run the tool on HTTP %i, even if the body says approved",
    async (status) => {
      const omega = await stub((_req, res) => json(res, status, approvedBody()));
      const t = tool();
      const gate = createOmegaEngineToolGate({ config: config(omega.url) });

      await expectBlocked(gate.authorizeAndRun(intent, t.run), "rejected");

      expect(t.ran()).toBe(false);
    },
  );

  it("does not follow a redirect (the key is never sent on to another host)", async () => {
    const elsewhere = await stub((_req, res) => json(res, 200, approvedBody()));
    const omega = await stub((_req, res) => {
      res.writeHead(307, { location: `${elsewhere.url}/api/authorize` });
      res.end();
    });
    const t = tool();
    const gate = createOmegaEngineToolGate({ config: config(omega.url) });

    await expectBlocked(gate.authorizeAndRun(intent, t.run), "rejected");

    expect(elsewhere.requests).toHaveLength(0);
    expect(t.ran()).toBe(false);
  });

  it("does not run the tool, or call anyone, when OmegaEngine is not configured", async () => {
    const t = tool();
    const gate = createOmegaEngineToolGate({ config: null, configError: "OMEGAENGINE_URL is not set" });

    const err = await expectBlocked(gate.authorizeAndRun(intent, t.run), "not_configured");

    expect(gate.configured).toBe(false);
    expect(err.record.reason).toContain("OMEGAENGINE_URL is not set");
    expect(t.ran()).toBe(false);
  });

  it("does not run the tool when the agent has no key and there is no default", async () => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const t = tool();
    const gate = createOmegaEngineToolGate({
      config: config(omega.url, { defaultApiKey: null, agentApiKeys: { "someone-else": "omega_live_x" } }),
    });

    await expectBlocked(gate.authorizeAndRun(intent, t.run), "not_configured");

    expect(omega.requests).toHaveLength(0);
    expect(t.ran()).toBe(false);
  });

  it.each([
    ["an array", ["a", "b"]],
    ["a string", "rm -rf /"],
    ["a number", 42],
    ["a circular object", (() => {
      const o: Record<string, unknown> = {};
      o.self = o;
      return o;
    })()],
  ])("does not run the tool when its arguments cannot be bound: %s", async (_label, parameters) => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const t = tool();
    const gate = createOmegaEngineToolGate({ config: config(omega.url) });

    await expectBlocked(gate.authorizeAndRun({ ...intent, parameters }, t.run), "unbindable");

    expect(omega.requests).toHaveLength(0);
    expect(t.ran()).toBe(false);
  });

  it("does not run the tool when the tool name is too long to bind", async () => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const t = tool();
    const gate = createOmegaEngineToolGate({ config: config(omega.url) });

    await expectBlocked(gate.authorizeAndRun({ ...intent, tool: `p:${"x".repeat(200)}` }, t.run), "unbindable");

    expect(omega.requests).toHaveLength(0);
    expect(t.ran()).toBe(false);
  });

  it("does not run the tool when the receipt cannot be kept", async () => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const t = tool();
    const gate = createOmegaEngineToolGate({
      config: config(omega.url),
      recordDecision: () => {
        throw new Error("activity log is down");
      },
    });

    const err = await expectBlocked(gate.authorizeAndRun(intent, t.run), "receipt_unrecorded");

    expect(err.httpStatus).toBe(503);
    expect(t.ran()).toBe(false);
  });

  it("does not run the tool when an async receipt write fails", async () => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const t = tool();
    const gate = createOmegaEngineToolGate({
      config: config(omega.url),
      recordDecision: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error("database write failed");
      },
    });

    await expectBlocked(gate.authorizeAndRun(intent, t.run), "receipt_unrecorded");

    expect(t.ran()).toBe(false);
  });

  it("waits for a slow receipt write before the tool runs", async () => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const t = tool();
    let ranBeforeKept: boolean | null = null;
    const gate = createOmegaEngineToolGate({
      config: config(omega.url),
      recordDecision: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        ranBeforeKept = t.ran();
      },
    });

    await gate.authorizeAndRun(intent, t.run);

    expect(ranBeforeKept).toBe(false);
    expect(t.ran()).toBe(true);
  });

  it("treats missing parameters as an empty argument object", async () => {
    const omega = await stub((_req, res) => json(res, 200, approvedBody()));
    const t = tool();
    const gate = createOmegaEngineToolGate({ config: config(omega.url) });

    await gate.authorizeAndRun({ ...intent, parameters: undefined }, t.run);

    expect(omega.requests[0]!.body).toMatchObject({ tool_args: {} });
    expect(t.written().args).toEqual({});
  });
});
