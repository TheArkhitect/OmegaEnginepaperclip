/**
 * The OmegaEngine gate for this Paperclip server.
 *
 * Every plugin tool dispatch asks OmegaEngine `POST /api/authorize` first
 * (see `@omegaengine/paperclip-gate`). This file builds that gate from the
 * environment and keeps every decision, with OmegaEngine's signed receipt when
 * it issues one, in Paperclip's activity log.
 *
 * There is no off switch. Without OmegaEngine settings the gate is built
 * anyway and blocks every tool dispatch.
 */

import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import {
  createOmegaEngineToolGate,
  loadOmegaEngineGateConfig,
  type OmegaEngineDecisionRecord,
  type ToolDispatchGate,
} from "@omegaengine/paperclip-gate";
import { logActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const OMEGAENGINE_TOOL_APPROVED_ACTION = "omegaengine.tool_dispatch.approved";
export const OMEGAENGINE_TOOL_BLOCKED_ACTION = "omegaengine.tool_dispatch.blocked";

/**
 * The activity log's agent and run columns are foreign keys. Fill them only
 * when that agent (in that company) and that run exist, so keeping the
 * evidence never fails on an id the caller made up; both ids always stay in
 * the record itself.
 */
async function linkedIds(db: Db, record: OmegaEngineDecisionRecord): Promise<{ agentId: string | null; runId: string | null }> {
  let agentId: string | null = null;
  let runId: string | null = null;
  if (UUID_RE.test(record.agentId) && UUID_RE.test(record.companyId)) {
    const rows = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, record.agentId), eq(agents.companyId, record.companyId)))
      .limit(1);
    agentId = rows[0]?.id ?? null;
  }
  if (UUID_RE.test(record.runId) && UUID_RE.test(record.companyId)) {
    const rows = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, record.runId), eq(heartbeatRuns.companyId, record.companyId)))
      .limit(1);
    runId = rows[0]?.id ?? null;
  }
  return { agentId, runId };
}

/** Keep one decision in the activity log. Throws if it cannot be kept. */
export async function keepOmegaEngineDecision(db: Db, record: OmegaEngineDecisionRecord): Promise<void> {
  const { agentId, runId } = await linkedIds(db, record);
  await logActivity(db, {
    companyId: record.companyId,
    actorType: "agent",
    actorId: record.agentId,
    action: record.allowed ? OMEGAENGINE_TOOL_APPROVED_ACTION : OMEGAENGINE_TOOL_BLOCKED_ACTION,
    entityType: "plugin_tool",
    entityId: record.tool,
    agentId,
    runId,
    details: { ...record },
  });
}

export function createPaperclipToolGate(
  db: Db,
  env: Record<string, string | undefined> = process.env,
): ToolDispatchGate {
  const log = logger.child({ service: "omegaengine-tool-gate" });
  const loaded = loadOmegaEngineGateConfig(env);

  if (loaded.ok) {
    log.info(
      {
        omegaengine: loaded.config.baseUrl.origin,
        agentsWithOwnKey: Object.keys(loaded.config.agentApiKeys).length,
        hasDefaultKey: loaded.config.defaultApiKey !== null,
        timeoutMs: loaded.config.timeoutMs,
      },
      "OmegaEngine gate on: every plugin tool dispatch asks POST /api/authorize first and fails closed",
    );
  } else {
    log.warn(
      { reason: loaded.error },
      "OmegaEngine gate is not configured: every plugin tool dispatch will be blocked",
    );
  }

  return createOmegaEngineToolGate({
    config: loaded.ok ? loaded.config : null,
    configError: loaded.ok ? undefined : loaded.error,
    recordDecision: (record) => keepOmegaEngineDecision(db, record),
    onRecordError: (err, record) => {
      log.error(
        {
          tool: record.tool,
          outcome: record.outcome,
          err: err instanceof Error ? err.message : String(err),
        },
        "could not keep a blocked OmegaEngine decision (the tool still did not run)",
      );
    },
  });
}
