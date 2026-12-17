/**
 * Every OmegaEngine decision on a tool dispatch is kept in Paperclip's
 * activity log, with OmegaEngine's signed receipt intact (real Postgres).
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { activityLog, agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import type { OmegaEngineDecisionRecord } from "@omegaengine/paperclip-gate";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  keepOmegaEngineDecision,
  OMEGAENGINE_TOOL_APPROVED_ACTION,
  OMEGAENGINE_TOOL_BLOCKED_ACTION,
} from "../services/omegaengine-tool-gate.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

function record(overrides: Partial<OmegaEngineDecisionRecord>): OmegaEngineDecisionRecord {
  return {
    provider: "omegaengine",
    tool: "acme.ops:post-status",
    pluginKey: "acme.ops",
    agentId: randomUUID(),
    runId: randomUUID(),
    companyId: randomUUID(),
    projectId: randomUUID(),
    omegaAgentId: "paperclip:x",
    outcome: "approved",
    allowed: true,
    reason: "within policy",
    decidedAt: new Date().toISOString(),
    durationMs: 12,
    omegaengineOrigin: "http://localhost:3000",
    httpStatus: 200,
    decision: "approved",
    mode: "live",
    reasonCode: null,
    retryable: null,
    remediation: null,
    auditId: "audit-1",
    ledgerId: "ledger-1",
    actionHash: "d".repeat(64),
    policyVersion: "v1",
    policyHash: "e".repeat(64),
    approvalId: null,
    humanActionUrl: null,
    permitExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    receiptJson: JSON.stringify({ receiptId: "rcpt-1", signatureV2: "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJyIn0.c2ln" }),
    locked: [],
    ...overrides,
  };
}

describeEmbeddedPostgres("keepOmegaEngineDecision (real Postgres)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId: string;
  let agentId: string;
  let runId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-omegaengine-gate-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    companyId = randomUUID();
    agentId = randomUUID();
    runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Omega Co",
      issuePrefix: `O${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Chief of staff",
      role: "ceo",
      status: "active",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      startedAt: new Date(),
      updatedAt: new Date(),
    });
  }

  it("keeps an approval against the real agent and run, with the signed receipt intact", async () => {
    await seed();
    const r = record({ companyId, agentId, runId });

    await keepOmegaEngineDecision(db, r);

    const rows = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.action).toBe(OMEGAENGINE_TOOL_APPROVED_ACTION);
    expect(row.entityType).toBe("plugin_tool");
    expect(row.entityId).toBe("acme.ops:post-status");
    expect(row.agentId).toBe(agentId);
    expect(row.runId).toBe(runId);
    const details = row.details as Record<string, unknown>;
    expect(details.outcome).toBe("approved");
    expect(details.auditId).toBe("audit-1");
    expect(details.ledgerId).toBe("ledger-1");
    // Redaction would blank a bare JWS; kept as a JSON string, the receipt survives.
    expect(JSON.parse(details.receiptJson as string)).toEqual(JSON.parse(r.receiptJson!));
  });

  it("keeps a blocked dispatch even when the run id is unknown", async () => {
    await seed();
    const unknownRun = randomUUID();

    await keepOmegaEngineDecision(
      db,
      record({ companyId, agentId, runId: unknownRun, outcome: "unreachable", allowed: false, decision: null, receiptJson: null }),
    );

    const rows = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.action).toBe(OMEGAENGINE_TOOL_BLOCKED_ACTION);
    expect(rows[0]!.agentId).toBe(agentId);
    expect(rows[0]!.runId).toBeNull();
    expect((rows[0]!.details as Record<string, unknown>).runId).toBe(unknownRun);
  });

  it("does not link an agent from another company", async () => {
    await seed();
    const otherCompany = randomUUID();
    await db.insert(companies).values({
      id: otherCompany,
      name: "Other Co",
      issuePrefix: `X${otherCompany.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await keepOmegaEngineDecision(db, record({ companyId: otherCompany, agentId, runId }));

    const rows = await db.select().from(activityLog).where(eq(activityLog.companyId, otherCompany));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.agentId).toBeNull();
    expect(rows[0]!.runId).toBeNull();
  });

  it("throws when the decision cannot be kept (so an approved tool would not run)", async () => {
    // A company that does not exist violates the activity log's foreign key.
    await expect(keepOmegaEngineDecision(db, record({}))).rejects.toThrow();
  });
});
