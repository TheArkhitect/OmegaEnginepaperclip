import { z } from "zod";
import type {
  GateOutcome,
  OmegaEngineDecisionRecord,
  OmegaEngineGateConfig,
  OmegaEnginePermit,
  ToolDispatchIntent,
} from "./types.js";

/** OmegaEngine's `tool_name` limit. */
const MAX_TOOL_NAME_LENGTH = 128;
/** OmegaEngine's `agent_id` limit. */
const MAX_AGENT_ID_LENGTH = 128;
const USER_AGENT = "omegaengine-paperclip-gate/0.1.0";

/**
 * The dispatch did not run. `record` says why and is what Paperclip keeps;
 * `httpStatus` is the status a host route should answer with.
 */
export class ToolDispatchBlockedError extends Error {
  readonly record: OmegaEngineDecisionRecord;
  readonly httpStatus: number;

  constructor(record: OmegaEngineDecisionRecord) {
    super(`OmegaEngine gate blocked tool "${record.tool}" (${record.outcome}): ${record.reason}`);
    this.name = "ToolDispatchBlockedError";
    this.record = record;
    this.httpStatus = httpStatusFor(record.outcome);
  }
}

function httpStatusFor(outcome: GateOutcome): number {
  switch (outcome) {
    case "denied":
      return 403;
    case "escalated":
      return 409;
    case "unbindable":
      return 400;
    default:
      return 503;
  }
}

export interface ToolDispatchGate {
  /** False when OmegaEngine is not configured: every dispatch is then blocked. */
  readonly configured: boolean;
  /**
   * Ask OmegaEngine, keep the decision, and only on a live approval with a
   * permit call `run` with that permit and the exact arguments OmegaEngine
   * saw. Anything else throws `ToolDispatchBlockedError` and `run` is never
   * called.
   */
  authorizeAndRun<T>(
    intent: ToolDispatchIntent,
    run: (permit: OmegaEnginePermit, boundArgs: Record<string, unknown>) => Promise<T>,
  ): Promise<{ result: T; record: OmegaEngineDecisionRecord }>;
}

export interface OmegaEngineToolGateOptions {
  /** `null` means not configured: every dispatch is blocked. */
  config: OmegaEngineGateConfig | null;
  /** Why the config is missing, for the record. */
  configError?: string;
  /**
   * Keep the decision. Called for every dispatch, before an approved tool
   * runs. If it throws on an approval, the tool does not run.
   */
  recordDecision?: (record: OmegaEngineDecisionRecord) => void | Promise<void>;
  /** Told when a blocked dispatch's record could not be kept (it stays blocked). */
  onRecordError?: (error: unknown, record: OmegaEngineDecisionRecord) => void;
  fetch?: typeof fetch;
  now?: () => Date;
}

const optionalString = z.string().nullish();
const DecisionBodySchema = z
  .object({
    decision: z.enum(["approved", "denied", "escalated"]),
    reason: optionalString,
    requires_human: z.boolean().nullish(),
    audit_id: optionalString,
    mode: z.enum(["live", "test"]).nullish(),
    approval_id: optionalString,
    authorization_id: optionalString,
    action_hash: optionalString,
    policy_version: optionalString,
    policy_hash: optionalString,
    execution_capability: optionalString,
    capability_expires_at: optionalString,
    receipt: z.unknown().optional(),
    locked: z.array(z.string()).nullish(),
    reason_code: optionalString,
    retryable: z.boolean().nullish(),
    remediation: optionalString,
    human_action_url: optionalString,
  })
  .passthrough();
type DecisionBody = z.infer<typeof DecisionBodySchema>;

/** A lenient read of a non-200 body, only to explain the refusal. */
const RefusalBodySchema = z
  .object({
    decision: optionalString,
    reason: optionalString,
    error: optionalString,
    reason_code: optionalString,
    retryable: z.boolean().nullish(),
    remediation: optionalString,
    audit_id: optionalString,
  })
  .passthrough();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Bind the arguments: a JSON round trip gives the exact object OmegaEngine is
 * asked about, and the tool later receives that same object (not the caller's,
 * which could change after the approval).
 */
function bindArguments(parameters: unknown): { ok: true; args: Record<string, unknown> } | { ok: false; reason: string } {
  const source = parameters === undefined || parameters === null ? {} : parameters;
  if (!isPlainObject(source)) {
    return { ok: false, reason: "tool arguments must be a JSON object to be bound to an exact action" };
  }
  let copy: unknown;
  try {
    copy = JSON.parse(JSON.stringify(source));
  } catch {
    return { ok: false, reason: "tool arguments cannot be serialised as JSON" };
  }
  if (!isPlainObject(copy)) {
    return { ok: false, reason: "tool arguments must serialise to a JSON object" };
  }
  return { ok: true, args: copy };
}

export function createOmegaEngineToolGate(options: OmegaEngineToolGateOptions): ToolDispatchGate {
  const { config, recordDecision, onRecordError } = options;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());

  function newRecord(intent: ToolDispatchIntent, startedAt: number): OmegaEngineDecisionRecord {
    return {
      provider: "omegaengine",
      tool: intent.tool,
      pluginKey: intent.pluginKey ?? null,
      agentId: intent.context.agentId,
      runId: intent.context.runId,
      companyId: intent.context.companyId,
      projectId: intent.context.projectId,
      omegaAgentId: `paperclip:${intent.context.agentId}`,
      outcome: "not_configured",
      allowed: false,
      reason: "",
      decidedAt: now().toISOString(),
      durationMs: Date.now() - startedAt,
      omegaengineOrigin: config ? config.baseUrl.origin : null,
      httpStatus: null,
      decision: null,
      mode: null,
      reasonCode: null,
      retryable: null,
      remediation: null,
      auditId: null,
      ledgerId: null,
      actionHash: null,
      policyVersion: null,
      policyHash: null,
      approvalId: null,
      humanActionUrl: null,
      permitExpiresAt: null,
      receiptJson: null,
      locked: [],
    };
  }

  async function keepBlocked(record: OmegaEngineDecisionRecord): Promise<never> {
    try {
      await recordDecision?.(record);
    } catch (err) {
      onRecordError?.(err, record);
    }
    throw new ToolDispatchBlockedError(record);
  }

  function block(
    record: OmegaEngineDecisionRecord,
    outcome: Exclude<GateOutcome, "approved">,
    reason: string,
    startedAt: number,
  ): Promise<never> {
    record.outcome = outcome;
    record.allowed = false;
    record.reason = reason;
    record.durationMs = Date.now() - startedAt;
    return keepBlocked(record);
  }

  function fillFromDecision(record: OmegaEngineDecisionRecord, body: DecisionBody): void {
    record.decision = body.decision;
    record.mode = body.mode ?? null;
    record.reasonCode = body.reason_code ?? null;
    record.retryable = body.retryable ?? null;
    record.remediation = body.remediation ?? null;
    record.auditId = body.audit_id ?? null;
    record.ledgerId = body.authorization_id ?? null;
    record.actionHash = body.action_hash ?? null;
    record.policyVersion = body.policy_version ?? null;
    record.policyHash = body.policy_hash ?? null;
    record.approvalId = body.approval_id ?? null;
    record.humanActionUrl = body.human_action_url ?? null;
    record.permitExpiresAt = body.capability_expires_at ?? null;
    record.locked = body.locked ?? [];
    if (body.receipt !== undefined && body.receipt !== null) {
      record.receiptJson = JSON.stringify(body.receipt);
    }
  }

  return {
    configured: config !== null,

    async authorizeAndRun(intent, run) {
      const startedAt = Date.now();
      const record = newRecord(intent, startedAt);

      if (!config) {
        return block(
          record,
          "not_configured",
          `OmegaEngine is not configured: ${options.configError ?? "no settings"}. Every tool dispatch is blocked until it is.`,
          startedAt,
        );
      }

      const apiKey = config.agentApiKeys[intent.context.agentId] ?? config.defaultApiKey;
      if (!apiKey) {
        return block(
          record,
          "not_configured",
          `No OmegaEngine key for agent ${intent.context.agentId} and no default key`,
          startedAt,
        );
      }

      const toolName = intent.tool.trim();
      if (toolName.length === 0 || toolName.length > MAX_TOOL_NAME_LENGTH) {
        return block(record, "unbindable", `tool name must be 1 to ${MAX_TOOL_NAME_LENGTH} characters`, startedAt);
      }
      if (record.omegaAgentId.length > MAX_AGENT_ID_LENGTH) {
        return block(record, "unbindable", `agent id must be at most ${MAX_AGENT_ID_LENGTH} characters`, startedAt);
      }
      const bound = bindArguments(intent.parameters);
      if (!bound.ok) {
        return block(record, "unbindable", bound.reason, startedAt);
      }

      const requestBody = {
        agent_id: record.omegaAgentId,
        action: `Paperclip agent ${intent.context.agentId} runs tool ${toolName}`,
        tool_name: toolName,
        tool_args: bound.args,
        metadata: {
          source: "paperclip",
          paperclip: {
            agentId: intent.context.agentId,
            runId: intent.context.runId,
            companyId: intent.context.companyId,
            projectId: intent.context.projectId,
            pluginKey: intent.pluginKey ?? null,
          },
        },
        receipt: config.requestReceipt,
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs);
      let status: number;
      let text: string;
      try {
        const response = await fetchImpl(new URL("/api/authorize", config.baseUrl), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "x-api-key": apiKey,
            "idempotency-key": `paperclip-tool-${globalThis.crypto.randomUUID()}`,
            "user-agent": USER_AGENT,
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
          // Never follow a redirect: the key must not be re-sent to another place.
          redirect: "manual",
        });
        status = response.status;
        text = await response.text();
      } catch (err) {
        if (controller.signal.aborted) {
          return block(record, "timeout", `OmegaEngine did not answer within ${config.timeoutMs} ms`, startedAt);
        }
        // Node's fetch puts the real reason on `cause` (e.g. code ECONNREFUSED, empty message).
        const cause = err instanceof Error ? (err.cause as { code?: unknown; message?: unknown } | undefined) : undefined;
        const detail =
          (typeof cause?.code === "string" && cause.code) ||
          (typeof cause?.message === "string" && cause.message) ||
          (err instanceof Error ? err.message : String(err)) ||
          "connection failed";
        return block(record, "unreachable", `OmegaEngine could not be reached: ${detail}`, startedAt);
      } finally {
        clearTimeout(timer);
      }

      record.httpStatus = status;

      if (status !== 200) {
        let detail = "";
        try {
          const refusal = RefusalBodySchema.safeParse(JSON.parse(text));
          if (refusal.success) {
            record.decision = refusal.data.decision ?? null;
            record.reasonCode = refusal.data.reason_code ?? null;
            record.retryable = refusal.data.retryable ?? null;
            record.remediation = refusal.data.remediation ?? null;
            record.auditId = refusal.data.audit_id ?? null;
            detail = refusal.data.reason ?? refusal.data.error ?? "";
          }
        } catch {
          // Not JSON: the status alone explains it.
        }
        return block(
          record,
          "rejected",
          `OmegaEngine answered HTTP ${status}${detail ? `: ${detail}` : ""}`,
          startedAt,
        );
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return block(record, "malformed", "OmegaEngine's answer is not JSON", startedAt);
      }
      const parsed = DecisionBodySchema.safeParse(json);
      if (!parsed.success) {
        return block(record, "malformed", "OmegaEngine's answer is not a recognisable decision", startedAt);
      }
      const body = parsed.data;
      fillFromDecision(record, body);
      const reason = body.reason ?? "";

      if (body.decision === "denied") {
        return block(record, "denied", reason || "denied by OmegaEngine", startedAt);
      }
      if (body.decision === "escalated") {
        return block(
          record,
          "escalated",
          reason || "held by OmegaEngine for a human decision",
          startedAt,
        );
      }

      // Approved. It may run only with a live, unexpired, one-use permit.
      const capability = body.execution_capability;
      const expiresAt = body.capability_expires_at ? Date.parse(body.capability_expires_at) : Number.NaN;
      const permitProblem =
        body.mode !== "live"
          ? "the approval was not live (a test key never yields an executable permit)"
          : body.requires_human !== false
            ? "the approval still requires a human"
            : !capability
              ? "the approval carried no execution permit"
              : !body.audit_id
                ? "the approval carried no audit id"
                : Number.isNaN(expiresAt)
                  ? "the permit has no valid expiry"
                  : expiresAt <= now().getTime()
                    ? "the permit had already expired"
                    : null;
      if (permitProblem || !capability || !body.audit_id || !body.capability_expires_at) {
        return block(
          record,
          "approved_without_permit",
          `OmegaEngine approved, but ${permitProblem ?? "the permit is incomplete"}`,
          startedAt,
        );
      }

      record.outcome = "approved";
      record.allowed = true;
      record.reason = reason || "approved by OmegaEngine";
      record.durationMs = Date.now() - startedAt;

      // Keep the evidence before acting: no record, no run.
      try {
        await recordDecision?.(record);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const unrecorded: OmegaEngineDecisionRecord = { ...record };
        return block(
          unrecorded,
          "receipt_unrecorded",
          `OmegaEngine approved, but the decision could not be kept (${message}), so the tool does not run`,
          startedAt,
        );
      }

      const permit: OmegaEnginePermit = {
        provider: "omegaengine",
        executionCapability: capability,
        capabilityExpiresAt: body.capability_expires_at,
        auditId: body.audit_id,
        ledgerId: body.authorization_id ?? null,
        actionHash: body.action_hash ?? null,
      };
      const result = await run(permit, bound.args);
      return { result, record };
    },
  };
}
