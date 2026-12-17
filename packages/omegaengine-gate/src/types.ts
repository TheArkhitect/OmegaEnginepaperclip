/**
 * Types for the OmegaEngine gate on Paperclip tool dispatch.
 *
 * Every Paperclip plugin tool dispatch asks OmegaEngine `POST /api/authorize`
 * first. The tool runs only on a live approval that carries a one-use
 * execution permit. Every other answer, and no answer, means the tool does
 * not run.
 */

/** Where a dispatch comes from: the Paperclip agent run that wants the tool. */
export interface ToolDispatchContext {
  agentId: string;
  runId: string;
  companyId: string;
  projectId: string;
}

/** One tool dispatch, before it runs. */
export interface ToolDispatchIntent {
  /** Fully namespaced Paperclip tool name, e.g. `"acme.linear:search-issues"`. */
  tool: string;
  /** The arguments the tool will receive. Must be a JSON object (or absent). */
  parameters: unknown;
  context: ToolDispatchContext;
  /** The plugin key that provides the tool, for the record. */
  pluginKey?: string;
}

/**
 * The permit a tool carries when it runs. `executionCapability` is
 * OmegaEngine's one-use token bound to this exact tool and these exact
 * arguments. It is a bearer token: hand it only to the tool being run, never
 * store or log it.
 */
export interface OmegaEnginePermit {
  provider: "omegaengine";
  executionCapability: string;
  capabilityExpiresAt: string;
  auditId: string;
  ledgerId: string | null;
  actionHash: string | null;
}

/**
 * - `approved`: live approval with a permit. The only outcome that runs the tool.
 * - `denied`: OmegaEngine said no.
 * - `escalated`: held for a human; the tool waits for an approval.
 * - `approved_without_permit`: an approval that cannot execute (test mode, no
 *   permit, expired permit, or still needs a human).
 * - `rejected`: OmegaEngine answered with an HTTP status other than 200
 *   (bad key, quota, rate limit, server error, redirect).
 * - `malformed`: a 200 whose body is not a recognisable decision.
 * - `timeout`: no answer in time.
 * - `unreachable`: no connection (OmegaEngine stopped, DNS, TLS, network).
 * - `not_configured`: no OmegaEngine URL or no key for this agent.
 * - `unbindable`: the dispatch cannot be bound to an exact action (arguments
 *   are not a JSON object, or the tool name is too long).
 * - `receipt_unrecorded`: approved, but the decision record could not be kept,
 *   so the tool does not run without its evidence.
 */
export type GateOutcome =
  | "approved"
  | "denied"
  | "escalated"
  | "approved_without_permit"
  | "rejected"
  | "malformed"
  | "timeout"
  | "unreachable"
  | "not_configured"
  | "unbindable"
  | "receipt_unrecorded";

/**
 * What Paperclip keeps for every dispatch. Field names avoid words such as
 * "auth", "token" and "key" because Paperclip's activity-log redaction blanks
 * them; the signed receipt is kept as a JSON string so its JWS signature
 * survives redaction intact and stays verifiable.
 */
export interface OmegaEngineDecisionRecord {
  provider: "omegaengine";
  tool: string;
  pluginKey: string | null;
  agentId: string;
  runId: string;
  companyId: string;
  projectId: string;
  /** The agent id sent to OmegaEngine. */
  omegaAgentId: string;
  outcome: GateOutcome;
  allowed: boolean;
  reason: string;
  decidedAt: string;
  durationMs: number;
  omegaengineOrigin: string | null;
  httpStatus: number | null;
  /** OmegaEngine's own decision field, when it gave one. */
  decision: string | null;
  mode: string | null;
  reasonCode: string | null;
  retryable: boolean | null;
  remediation: string | null;
  auditId: string | null;
  ledgerId: string | null;
  actionHash: string | null;
  policyVersion: string | null;
  policyHash: string | null;
  approvalId: string | null;
  humanActionUrl: string | null;
  permitExpiresAt: string | null;
  /** OmegaEngine's signed authorization.v1 receipt, as JSON, when it issued one. */
  receiptJson: string | null;
  /** Opt-in features the caller's OmegaEngine plan does not include (e.g. "receipt"). */
  locked: string[];
}

export interface OmegaEngineGateConfig {
  /** OmegaEngine origin, e.g. `https://omegaengine.ai` or `http://localhost:3000`. */
  baseUrl: URL;
  /** Key used when the agent has no key of its own. */
  defaultApiKey: string | null;
  /** Paperclip agent id -> that agent's own OmegaEngine key (decision 0016: one key per role). */
  agentApiKeys: Record<string, string>;
  /** How long to wait for OmegaEngine before failing closed. */
  timeoutMs: number;
  /** Ask OmegaEngine for a signed receipt (Pro and above). */
  requestReceipt: boolean;
}
