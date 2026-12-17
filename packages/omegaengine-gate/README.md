# @omegaengine/paperclip-gate

Every Paperclip plugin tool dispatch asks OmegaEngine `POST /api/authorize`
first. The tool runs only on a clear, live approval. No approval, or no
answer, means the tool does not run.

## What it does

- **Where.** Inside `PluginToolRegistry.executeTool`
  (`server/src/services/plugin-tool-registry.ts`), right before the
  `executeTool` RPC to the plugin worker. That RPC is the only way a plugin
  tool runs; a test scans `server/src` and fails if a second call site
  appears. The route `POST /api/plugins/tools/execute` and the dispatcher
  both go through it.
- **What it asks.** `agent_id` `paperclip:<agent id>`, the exact namespaced
  `tool_name` and the exact `tool_args` (the JSON object the tool will
  receive), the run's company, project and run ids as metadata, a fresh
  idempotency key, and a request for a signed receipt.
- **When the tool runs.** Only when OmegaEngine answers HTTP 200,
  `decision: "approved"`, `mode: "live"`, `requires_human: false`, with a
  one-use `execution_capability` that has not expired. The tool then gets:
  - the exact arguments OmegaEngine saw (a copy made before asking, so a
    later change to the caller's object cannot slip through);
  - the permit, as `runContext.omegaenginePermit`. The run context is
    rebuilt by the host, so a caller cannot pass in a permit of its own.
- **When it does not run** (and what Paperclip's route answers):

  | OmegaEngine's answer | Outcome | HTTP |
  |---|---|---|
  | denied | `denied` | 403 |
  | held for a human (`escalated`) | `escalated`, with the approval link | 409 |
  | arguments not a JSON object, or tool name too long | `unbindable` (OmegaEngine not asked) | 400 |
  | approved but test mode, no permit, expired permit, or still needs a human | `approved_without_permit` | 503 |
  | any HTTP status but 200, including redirects (never followed) | `rejected` | 503 |
  | 200 that is not a recognisable decision | `malformed` | 503 |
  | no answer within the timeout | `timeout` | 503 |
  | no connection (OmegaEngine stopped, DNS, TLS) | `unreachable` | 503 |
  | no URL or no key for this agent | `not_configured` (OmegaEngine not asked) | 503 |
  | approved, but the decision could not be kept | `receipt_unrecorded` | 503 |

- **The receipt.** Every decision is kept in Paperclip's activity log as
  `omegaengine.tool_dispatch.approved` or `omegaengine.tool_dispatch.blocked`
  (entity `plugin_tool`, the tool name), with OmegaEngine's audit id, ledger
  id, action hash, policy version and hash. An approval is kept **before**
  the tool runs; if it cannot be kept, the tool does not run. OmegaEngine's
  signed `authorization.v1` receipt (Pro plan and above) is stored as the
  JSON string `receiptJson`: Paperclip's log redaction would blank a bare
  JWS signature, so the string form keeps it verifiable. The permit itself
  is a bearer token and is never kept or returned.

## Settings

Set on the Paperclip server process. There is **no off switch**: without
these settings every plugin tool dispatch is blocked, and the server logs
that at start.

| Variable | Meaning |
|---|---|
| `OMEGAENGINE_URL` | OmegaEngine origin. `https://`, or `http://` only for localhost. |
| `OMEGAENGINE_API_KEY` | Key used for agents without their own key. |
| `OMEGAENGINE_AGENT_KEYS` | JSON object: Paperclip agent id to that agent's own OmegaEngine key (one key per role, decision 0016). |
| `OMEGAENGINE_TIMEOUT_MS` | How long to wait for a decision (default 10000, at most 60000). |

The key needs an OmegaEngine plan that allows governed execution (Developer
or higher); a signed receipt needs Pro or higher (below that OmegaEngine
answers `locked: ["receipt"]` and the record says so). A test key
(`omega_test_…`) never yields a permit, so with one every tool is blocked.

## Tests

- `packages/omegaengine-gate/src/__tests__/` (56): a real HTTP server
  stands in for OmegaEngine; the "tool" writes a file and every case checks
  that file. Allow, deny, hold, every fail-closed case, OmegaEngine stopped
  (the server is closed so the port refuses), timeout, redirect.
- `server/src/__tests__/plugin-tool-omegaengine-gate.test.ts` (15): the real
  registry, dispatcher and HTTP route with a fake worker whose only effect
  is a file; OmegaEngine stopped returns 503 and no file; a source scan
  proves the registry is the only `executeTool` call site.
- `server/src/__tests__/omegaengine-tool-gate-activity.test.ts` (4, real
  embedded Postgres): decisions are kept, the signed receipt survives
  redaction, and a decision that cannot be kept throws.

Run: `pnpm test` (the package is in the root Vitest projects).

## Recorded run

[RECORDED-RUN-2026-12-17.md](RECORDED-RUN-2026-12-17.md): one role, a local
OmegaEngine, allowed / founder stop / OmegaEngine down.

## Not covered yet

1. **Agents cannot call plugin tools themselves.** Upstream Paperclip lets
   only the board call `POST /api/plugins/tools/execute`; an agent key gets
   403. Before the AI roles do real work through plugin tools, the route
   needs to accept an agent caller, bound to that agent's own id and company.
2. **The permit is carried, not consumed.** OmegaEngine has no public route
   for a third-party tool to consume a permit or report that it ran, so
   "one use" is not enforced for Paperclip tools and OmegaEngine's ledger
   shows no execution for them.
3. **Other plugin entry points** (`performAction`, `getData`, `runJob`,
   `handleWebhook`, `configChanged`) run plugin code but are not tool
   dispatches, and are not gated here.
4. **Tools inside an agent runtime** (Claude Code's Bash or Edit, Codex) are
   not Paperclip dispatches; OmegaEngine's agent hook covers those.
5. **The Paperclip MCP server** (`packages/mcp-server`) is a client of
   Paperclip's REST API, not a dispatch path, and is not gated here.

## Licence note

This package is our own code. Nothing in it is copied from Paperclip. A
transitive dependency of Paperclip's UI (`@codesandbox/nodebox`, through
`@mdxeditor/editor`) is under the Sustainable Use License, which allows
internal business use only: fine for running Paperclip ourselves, not for
distributing or selling this fork.
