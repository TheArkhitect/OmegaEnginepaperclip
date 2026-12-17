import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OmegaEnginePermit } from "../types.js";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

export interface OmegaStub {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

/**
 * A real HTTP server standing in for OmegaEngine. The handler decides the
 * answer; every request is recorded so tests can check what the gate sent.
 */
export async function startOmegaStub(
  handler: (req: RecordedRequest, res: ServerResponse) => void,
): Promise<OmegaStub> {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = raw;
      try {
        body = JSON.parse(raw);
      } catch {
        // keep raw
      }
      const recorded: RecordedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function approvedBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    decision: "approved",
    reason: "within policy",
    risk_score: 0.1,
    requires_human: false,
    audit_id: "audit-123",
    mode: "live",
    authorization_id: "authz-456",
    action_hash: "a".repeat(64),
    policy_version: "v7",
    policy_hash: "b".repeat(64),
    execution_capability: "cap.v1.one-use-permit",
    capability_expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
    receipt: {
      kind: "omega/receipt",
      version: "1",
      receiptId: "r-1",
      signatureV2: "aaa.bbb.ccc",
    },
    budget: { month_spend_usd: 0, month_limit_usd: null, remaining_usd: null },
    usage: { month_authorizations: 1, month_limit: null, remaining: null, overage_cents_per_authorization: 0 },
    billing: { overage_applied: false, overage_mode: null, overage_cents: 0, overage_usd: 0, overage_invoice_id: null },
    ...overrides,
  };
}

/**
 * The "tool": its only observable effect is a file on disk. Tests assert on
 * that file, never on log lines.
 */
export function createSideEffectTool() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-gate-tool-"));
  const file = path.join(dir, "tool-ran.json");
  return {
    file,
    ran: () => existsSync(file),
    written: () => JSON.parse(readFileSync(file, "utf8")) as { permit: OmegaEnginePermit; args: unknown },
    run: async (permit: OmegaEnginePermit, args: unknown) => {
      writeFileSync(file, JSON.stringify({ permit, args }));
      return { ok: true };
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export const intent = {
  tool: "acme.linear:create-issue",
  parameters: { title: "Ship B5", priority: 2 },
  context: {
    agentId: "11111111-1111-4111-8111-111111111111",
    runId: "22222222-2222-4222-8222-222222222222",
    companyId: "33333333-3333-4333-8333-333333333333",
    projectId: "44444444-4444-4444-8444-444444444444",
  },
  pluginKey: "acme.linear",
};
