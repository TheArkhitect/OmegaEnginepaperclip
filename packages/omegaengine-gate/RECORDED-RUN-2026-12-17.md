# B5 recorded run: one Paperclip role, decided by a local OmegaEngine (2026-12-17)

**What ran.** This fork (branch `omegaengine/b5-authorize-gate`) on this
machine with an isolated Paperclip home, and OmegaEngine at `main`
(`6ca7ac30`) with `npm run dev` on port 3300 against a throwaway local
Postgres. Production was not used (it answers HTTP 402).

**Setup, so the run can be judged.**

- Paperclip: company "OmegaEngine (B5 trial)", one role "Chief of staff"
  (process adapter), project "Company operations", one real heartbeat run
  of the role, and the repo's example plugin
  `@paperclipai/plugin-kitchen-sink-example` installed from its local path.
  Its `create-issue` tool's only side effect is a Paperclip issue, so the
  issue count says whether the tool ran.
- OmegaEngine: a local test account made with OmegaEngine's own
  `POST /api/auth/signup`, which issues a live key. A free-plan key is
  refused ("Governed execution requires the Developer plan or higher"), and
  the gate treated that as no-run. The test account was then set to the Pro
  plan **directly in the throwaway database** (no payment) so approvals
  carry a permit and a signed receipt. A local receipt-signing key was made
  with `scripts/gen-attestation-key.ts --receipt`.
- **Who dispatched.** Upstream Paperclip lets only the board call
  `POST /api/plugins/tools/execute`; an agent's own key gets 403. So the
  board dispatched the tool **on the role's behalf**, with the role's real
  agent id, run id, company and project. The role did not decide to call
  the tool on its own. Letting agents call the route themselves is a
  follow-up (see README, "Not covered yet").
- The founder's stop used OmegaEngine's console route
  `POST /api/ops/agent-actions/stop` with a signed-in session of the test
  account (workspace scope; the per-agent scope answers `AGENT_NOT_FOUND`
  for an agent that has only used `/api/authorize`).

**Result.** Allowed: the tool ran (1 issue). Founder stop on: OmegaEngine
denied, no issue. OmegaEngine down: Paperclip answered 503, no issue. All
three decisions are in Paperclip's activity log; OmegaEngine's ledger has
the two it saw.

## Log

```
# B5 recorded run, phase 1 (started 2026-12-17T09:48:26Z)
Paperclip company 0ee49a92-0dec-46f8-a487-e272ab20c1a9 | role 'Chief of staff' af5b2774-a48b-48f8-9360-885171aa22e4 | project 249eb0d9-2fea-4b42-a611-3b75d88e7ba7 | heartbeat run f25639ee-f48b-4076-9d14-b5479452d4c8
Gate: every plugin tool dispatch -> http://localhost:3300/api/authorize (local OmegaEngine at main)

    Paperclip issues now (before): 0 []

## 1. Allowed: OmegaEngine approves, the tool runs
[2026-12-17T09:48:26Z] Paperclip role 'Chief of staff' dispatches paperclip-kitchen-sink-example:create-issue {title: 'Daily brief for the founder (B5 trial)'}
    Paperclip answered HTTP 200
    OmegaEngine outcome: approved | decision: approved | reason: within policy limits
    OmegaEngine audit id: d3a69558-0661-456d-82f4-a9412e546693 | ledger id: authz_a90957cd146f48298b418871d8ca1770 | mode: live
    signed receipt kept: receiptId db2aed84f4e729dbb78c2f651e1e7d8f2fe94a531ad4503ff815eb39fd09239a | kind omega-receipt v1 | signature 398 chars
    tool result: Created issue Daily brief for the founder (B5 trial)
    Paperclip issues now (after the allowed call): 1 ['Daily brief for the founder (B5 trial)']

## 2. Stopped: the founder stops every agent, the tool does not run
[2026-12-17T09:48:27Z] Founder presses STOP on every agent in the local OmegaEngine console -> HTTP 200 {'ok': True, 'scope': 'workspace', 'agentId': None, 'nodeId': None, 'runId': None, 'stopped': True}
[2026-12-17T09:48:27Z] Paperclip role 'Chief of staff' dispatches paperclip-kitchen-sink-example:create-issue {title: "Should not exist: dispatched while the founder's stop is on"}
    Paperclip answered HTTP 403
    OmegaEngine outcome: denied | decision: denied | reason: Every agent in this workspace is stopped: B5 trial: founder stop
    OmegaEngine audit id: cc060f16-e4b5-4d0a-8fb6-8fb4a6393bdf | ledger id: authz_764aad6eed0b467a8941d0ef7d52a12b | mode: live
    signed receipt kept: receiptId 5bc8db3c825d65d82c765d7373e1105bed9109fde7a0b9464717fe3263fb568a | kind omega-receipt v1 | signature 398 chars
    Paperclip issues now (after the stopped call): 1 ['Daily brief for the founder (B5 trial)']
[2026-12-17T09:48:27Z] Founder resumes the workspace in the local OmegaEngine console -> HTTP 200 {'ok': True, 'scope': 'workspace', 'agentId': None, 'nodeId': None, 'runId': None, 'stopped': False}

phase 1 OK (2026-12-17T09:48:27Z)

[OmegaEngine dev server stopped here]

# B5 recorded run, phase 2 (started 2026-12-17T09:48:42Z): OmegaEngine is stopped
    check: http://localhost:3300/api/ping -> URLError ([Errno 61] Connection refused)
    Paperclip issues now (before): 1 ['Daily brief for the founder (B5 trial)']

## 3. OmegaEngine down: no answer means no run
[2026-12-17T09:48:42Z] Paperclip role 'Chief of staff' dispatches paperclip-kitchen-sink-example:create-issue {title: 'Should not exist: dispatched while OmegaEngine is down'}
    Paperclip answered HTTP 503
    OmegaEngine outcome: unreachable | decision: None | reason: OmegaEngine could not be reached: 
    Paperclip issues now (after the call with OmegaEngine down): 1 ['Daily brief for the founder (B5 trial)']

phase 2 OK (2026-12-17T09:48:42Z)

# B5 recorded run, evidence (2026-12-17T09:48:42Z)

## Paperclip activity log: every decision kept
    2026-12-17T09:48:27.181Z omegaengine.tool_dispatch.approved tool=paperclip-kitchen-sink-example:create-issue agent=af5b2774-a48b-48f8-9360-885171aa22e4 run=f25639ee-f48b-4076-9d14-b5479452d4c8 outcome=approved auditId=d3a69558-0661-456d-82f4-a9412e546693 receipt=yes
    2026-12-17T09:48:27.577Z omegaengine.tool_dispatch.blocked tool=paperclip-kitchen-sink-example:create-issue agent=af5b2774-a48b-48f8-9360-885171aa22e4 run=f25639ee-f48b-4076-9d14-b5479452d4c8 outcome=denied auditId=cc060f16-e4b5-4d0a-8fb6-8fb4a6393bdf receipt=yes
    2026-12-17T09:48:42.131Z omegaengine.tool_dispatch.blocked tool=paperclip-kitchen-sink-example:create-issue agent=af5b2774-a48b-48f8-9360-885171aa22e4 run=f25639ee-f48b-4076-9d14-b5479452d4c8 outcome=unreachable auditId=None receipt=no

## Paperclip issues (the tool's only side effect)
    - Daily brief for the founder (B5 trial)

## OmegaEngine side (local database, AuthorizationLedger rows for the role)
        createdAt        |                    agentId                     | decision |                            reason                            | actionCategory | permit_issued | capabilityConsumedAt 
-------------------------+------------------------------------------------+----------+--------------------------------------------------------------+----------------+---------------+----------------------
 2026-12-17 09:48:27.094 | paperclip:af5b2774-a48b-48f8-9360-885171aa22e4 | approved | within policy limits                                         | DATA_WRITE     | t             | 
 2026-12-17 09:48:27.517 | paperclip:af5b2774-a48b-48f8-9360-885171aa22e4 | denied   | Every agent in this workspace is stopped: B5 trial: founder  | DATA_WRITE     | f             | 
(2 rows)

```

Notes on the log:

- The unreachable reason is blank in this run (`could not be reached: `)
  because Node's fetch puts `ECONNREFUSED` in the error's `code`, not its
  message. Fixed after the run in `gate.ts`; the gate test now checks the
  reason says `ECONNREFUSED`.
- `capabilityConsumedAt` is empty for the approved row: the permit was
  carried to the tool, but OmegaEngine has no public route for a third-party
  tool to consume it, so OmegaEngine does not know the tool ran (README,
  "Not covered yet").
- The first attempt at this run failed with HTTP 502 "worker ... is not
  running" before the gate was reached: an upstream Paperclip bug (the
  plugin loader registered tools without the plugin's database id). The
  fork now carries upstream's own fix; the log above is the rerun.
