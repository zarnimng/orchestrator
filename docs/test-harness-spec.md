# Test Harness — Specification

Companion to the [POC Design](./poc-design.md). Defines how a QA agent (or any external test driver) interfaces with the orchestrator to validate every scenario.

---

## Design Principles

1. **The orchestrator doesn't know it's being tested.** Tests use the same interfaces production code uses. No test-only code paths in the orchestrator.
2. **Mock at the agent boundary, not the orchestrator boundary.** The orchestrator's `AgentExecutor` interface is the injection point. Everything above it (event loop, state machine, scheduler) runs for real.
3. **Real Gitea, not mocked.** Gitea is cheap, fast, and catches real integration bugs. A mock would be more fragile than the real thing.
4. **Scenarios are deterministic by default.** Use mock agents for predictable behavior. Reserve real agents for explicit smoke tests.

---

## Architecture

```
┌──────────────────────────────────────────────────────┐
│  QA Agent / Test Driver                              │
│                                                      │
│  Calls OrchestratorTestAPI (same-process import)     │
│  Calls GiteaFixtures for setup/teardown              │
│  Reads SQLite directly for assertions                │
│  Scripts MockAgent behaviors per scenario             │
└─────────────┬──────────────┬─────────────────────────┘
              │              │
              ▼              ▼
┌──────────────────┐  ┌─────────────────┐
│  Orchestrator    │  │  Gitea          │
│  (real, in-proc) │  │  (real, Docker) │
│                  │  │                 │
│  AgentExecutor   │  │  REST API       │
│  ┌────────────┐  │  │                 │
│  │ MockAgent  │  │  │                 │
│  │    OR      │  │  │                 │
│  │ RealAgent  │  │  │                 │
│  └────────────┘  │  │                 │
└──────────────────┘  └─────────────────┘
```

---

## 1. AgentExecutor Interface

This is the **only** abstraction the orchestrator needs for testability. It's the boundary between the orchestrator and agent execution. The real wrapper and mock agents both implement it.

```typescript
// --- The interface the orchestrator depends on ---

interface AgentExecutor {
  execute(params: ExecuteParams): Promise<TaskResult>;
  pause(taskId: string): Promise<void>;
  cancel(taskId: string): Promise<void>;
}

interface ExecuteParams {
  taskId: string;
  agentRole: AgentRole;
  prompt: string;
  contextPacket: ContextPacket;
  sessionId?: string;          // for resume
}

// --- Real implementation (production) ---

class WrapperAgentExecutor implements AgentExecutor {
  // Forks a child process, runs the Claude Agent SDK,
  // hooks into PreToolUse/PostToolUse, manages checkpoints.
  // This is the full wrapper from the POC design.
}

// --- Mock implementation (testing) ---

class MockAgentExecutor implements AgentExecutor {
  // Executes a scripted behavior sequence.
  // No LLM calls. No child processes.
  // Returns predetermined results with realistic timing metadata.
}
```

**Orchestrator setup:**

```typescript
// Production
const orchestrator = new Orchestrator({
  agentExecutor: new WrapperAgentExecutor(sdkConfig),
  db: new Database("orchestrator.sqlite"),
  giteaClient: new GiteaClient(giteaUrl),
});

// Testing
const orchestrator = new Orchestrator({
  agentExecutor: new MockAgentExecutor(),
  db: new Database(":memory:"),      // or temp file for crash tests
  giteaClient: new GiteaClient(giteaUrl),  // real Gitea
});
```

**Build implication:** The orchestrator must accept `AgentExecutor` as a constructor dependency from Phase 2 onward. This is a clean dependency injection — not a test hack, it's good architecture that also enables future executor swaps (e.g., different LLM providers).

---

## 2. Mock Agent Scripting

The mock agent doesn't call an LLM. Instead, it executes a **behavior script** — a sequence of actions that simulate what a real agent would do. The QA agent writes the script per scenario.

### Behavior Script Model

```typescript
type MockAction =
  | { action: "tool_call"; tool: string; input: Record<string, any>; output: any; succeeds: boolean }
  | { action: "request_info"; query: string; context: string }
  | { action: "escalate"; blocker: string; attempted: string }
  | { action: "report_progress"; summary: string }
  | { action: "crash" }         // simulate process death
  | { action: "stall"; durationMs: number }  // simulate no activity
  | { action: "complete"; output: string; summary: string }
  | { action: "fail"; reason: string };

interface MockBehaviorScript {
  actions: MockAction[];
  // Optional overrides
  checkpointInterval?: number;   // force durable checkpoint every N actions
  sessionId?: string;            // simulate session ID for resume tests
}
```

### How it works

The `MockAgentExecutor` processes the script sequentially:

1. For each `tool_call` action: generates a `RawCheckpoint` (same structure as the real wrapper), updates metrics, checks durable checkpoint triggers
2. For `request_info` / `escalate`: returns `TaskSuspended` with the request payload and a summary derived from completed actions
3. For `crash`: returns `TaskFailed` with the last checkpoint
4. For `complete`: returns `TaskCompleted` with the specified output
5. For `stall`: waits the specified duration, generating no checkpoints (triggers stall detection if orchestrator is watching)

**Critically:** The mock generates real checkpoint data. The orchestrator sees the same `TaskResult` and `DurableCheckpoint` types whether running real or mock agents. This means crash recovery, scheduling, and state management are tested against realistic data.

### Example Scripts

**P1-S1 (Goal lifecycle happy path) — Planner mock:**
```typescript
const plannerScript: MockBehaviorScript = {
  actions: [
    { action: "tool_call", tool: "read_file", input: { path: "src/" }, output: "file listing...", succeeds: true },
    { action: "tool_call", tool: "read_file", input: { path: "package.json" }, output: "{...}", succeeds: true },
    {
      action: "complete",
      output: JSON.stringify({
        tasks: [
          { id: "task-1", type: "code", description: "Implement feature", dependsOn: [] },
          { id: "task-2", type: "code", description: "Add tests", dependsOn: ["task-1"] },
        ]
      }),
      summary: "Decomposed into 2 tasks: implement + test"
    }
  ]
};
```

**P2-S2 (Agent-initiated suspension) — Coder mock:**
```typescript
const coderSuspendScript: MockBehaviorScript = {
  actions: [
    { action: "tool_call", tool: "read_file", input: { path: "src/users.ts" }, output: "...", succeeds: true },
    { action: "tool_call", tool: "bash", input: { cmd: "npm test" }, output: "3 passing", succeeds: true },
    { action: "request_info", query: "What authentication library does this project use?", context: "Need to validate JWT tokens but can't find auth setup" },
  ]
};
```

**P2-E1 (Agent crashes mid-tool-call):**
```typescript
const crashScript: MockBehaviorScript = {
  actions: [
    { action: "tool_call", tool: "read_file", input: { path: "src/index.ts" }, output: "...", succeeds: true },
    { action: "tool_call", tool: "bash", input: { cmd: "npm install" }, output: "...", succeeds: true },
    { action: "crash" },
  ]
};
```

**P4-S6 (Stall detection):**
```typescript
const stallScript: MockBehaviorScript = {
  actions: [
    { action: "tool_call", tool: "bash", input: { cmd: "npm test" }, output: "failed", succeeds: false },
    { action: "tool_call", tool: "bash", input: { cmd: "npm test" }, output: "failed", succeeds: false },
    { action: "tool_call", tool: "bash", input: { cmd: "npm test" }, output: "failed", succeeds: false },
    { action: "tool_call", tool: "bash", input: { cmd: "npm test" }, output: "failed", succeeds: false },
    { action: "tool_call", tool: "bash", input: { cmd: "npm test" }, output: "failed", succeeds: false },
    { action: "tool_call", tool: "bash", input: { cmd: "npm test" }, output: "failed", succeeds: false },
    { action: "tool_call", tool: "bash", input: { cmd: "npm test" }, output: "failed", succeeds: false },
    { action: "tool_call", tool: "bash", input: { cmd: "npm test" }, output: "failed", succeeds: false },
    { action: "tool_call", tool: "bash", input: { cmd: "npm test" }, output: "failed", succeeds: false },
    { action: "tool_call", tool: "bash", input: { cmd: "npm test" }, output: "failed", succeeds: false },
  ]
};
```

### Gitea-Aware Mocks

For scenarios where the mock coder needs to actually create branches and PRs (Phase 3+), the mock executes Gitea API calls directly rather than simulating them:

```typescript
type MockAction =
  // ... existing actions ...
  | { action: "gitea_call"; method: "createBranch" | "commitFile" | "createPR" | "postReview"; params: Record<string, any> };
```

The mock uses the real `GiteaClient` to make these calls. This means the Gitea state is real — the QA agent can inspect it for assertions. The LLM decision-making is mocked; the Gitea side effects are real.

---

## 3. Orchestrator Test API

The QA agent needs to drive the orchestrator programmatically. This is **not** a separate API — it's the orchestrator's public TypeScript interface, imported directly.

```typescript
interface OrchestratorTestAPI {
  // --- Lifecycle ---
  start(): Promise<void>;
  drain(): Promise<void>;
  stop(): Promise<void>;

  // --- Goal operations (same as CLI would call) ---
  submitGoal(description: string, repoPath: string, priority?: number): Promise<string>;  // returns goal ID
  cancelGoal(goalId: string): Promise<void>;

  // --- Task operations ---
  pauseTask(taskId: string): Promise<void>;
  resolveInfoRequest(taskId: string, resolution: string): Promise<void>;

  // --- State inspection (read-only) ---
  getGoal(goalId: string): Goal | null;
  getTask(taskId: string): Task | null;
  getGoalTasks(goalId: string): Task[];
  getSchedulableTasks(goalId: string): Task[];
  getEventLog(filter?: { goalId?: string; type?: string; since?: number }): OrchestratorEvent[];
  getCheckpoints(taskId: string): DurableCheckpoint[];
  getAgentPool(): AgentSlot[];

  // --- Test controls (not exposed in production CLI) ---
  /** Inject a mock behavior for the next task of a given role */
  setMockBehavior(role: AgentRole, script: MockBehaviorScript): void;
  /** Inject a mock behavior for a specific task ID (higher priority than role-based) */
  setMockBehaviorForTask(taskId: string, script: MockBehaviorScript): void;
  /** Wait for the orchestrator to reach a quiescent state (no in-flight tasks, no pending scheduling) */
  waitForIdle(timeoutMs?: number): Promise<void>;
  /** Wait for a specific event type to be logged */
  waitForEvent(type: string, filter?: Record<string, any>, timeoutMs?: number): Promise<OrchestratorEvent>;
  /** Wait for a specific task to reach a target status */
  waitForTaskStatus(taskId: string, status: TaskStatus, timeoutMs?: number): Promise<Task>;
  /** Wait for a specific goal to reach a target status */
  waitForGoalStatus(goalId: string, status: GoalStatus, timeoutMs?: number): Promise<Goal>;
  /** Get the SQLite database path (for direct queries in assertions) */
  getDbPath(): string;
  /** Force a snapshot write (for crash recovery tests) */
  forceSnapshot(): Promise<void>;
  /** Get current event sequence number */
  getEventSeq(): number;
}
```

### Wait Helpers — Why They Matter

The orchestrator is event-driven and asynchronous. When the QA agent submits a goal, it can't immediately assert on the final state — the planner hasn't run yet. The `waitFor*` methods let the QA agent synchronize with the orchestrator's event loop:

```typescript
// Example: P4-S1 happy path
const goalId = await api.submitGoal("Add input validation", "/repos/test-app");
await api.waitForGoalStatus(goalId, "decomposed", 30_000);

const tasks = api.getGoalTasks(goalId);
// Assert planner produced expected structure

await api.waitForGoalStatus(goalId, "completed", 120_000);
// Assert all PRs merged, event log complete
```

### Mock Injection Flow

The QA agent pre-registers mock behaviors before triggering the orchestrator action that will need them:

```typescript
// Example: P2-S3 (orchestrator-initiated pause)
api.setMockBehavior("coder", {
  actions: [
    // Simulate a long-running task — many tool calls
    { action: "tool_call", tool: "read_file", ... },
    { action: "tool_call", tool: "bash", ... },
    { action: "tool_call", tool: "bash", ... },
    // Agent will be paused before these execute:
    { action: "tool_call", tool: "bash", ... },
    { action: "complete", output: "...", summary: "..." },
  ]
});

const goalId = await api.submitGoal("...", "/repos/test");
await api.waitForEvent("task_assigned", { role: "coder" });
const task = api.getGoalTasks(goalId).find(t => t.type === "code");

// Pause after the agent has made some progress
await sleep(100);  // let a few tool calls execute
await api.pauseTask(task.id);

await api.waitForTaskStatus(task.id, "suspended");
const result = api.getTask(task.id).result;
assert(result.type === "suspended");
assert(result.pendingRequest === null);  // orchestrator-initiated, not agent-initiated
assert(result.partialSummary.length > 0);
```

---

## 4. Gitea Fixtures

### Test Repo

A single fixture repo used across all scenarios. Created once during test suite setup:

```typescript
interface GiteaFixtures {
  // --- Setup (run once before test suite) ---
  /** Ensure Gitea is running and accessible */
  ensureGitea(): Promise<void>;
  /** Create or reset the fixture repo to a known state */
  resetFixtureRepo(): Promise<string>;  // returns repo name

  // --- Per-scenario setup ---
  /** Reset repo to clean state (hard reset main, delete all branches except main, close all PRs) */
  cleanRepo(repoName: string): Promise<void>;

  // --- Scenario-specific setup ---
  /** Create a branch with specific file changes (for reviewer scenarios) */
  createBranchWithChanges(repoName: string, branch: string, files: FileChange[]): Promise<void>;
  /** Create a PR in a specific state (for human review scenarios) */
  createPR(repoName: string, params: CreatePRParams): Promise<number>;  // returns PR number
  /** Post a review on a PR (simulate human review) */
  postHumanReview(repoName: string, prNumber: number, action: "approve" | "request_changes", comments?: ReviewComment[]): Promise<void>;
  /** Approve a PR as a human reviewer */
  approveAsHuman(repoName: string, prNumber: number): Promise<void>;

  // --- Assertions ---
  /** Check if a branch exists */
  branchExists(repoName: string, branch: string): Promise<boolean>;
  /** Check if a PR is merged */
  prIsMerged(repoName: string, prNumber: number): Promise<boolean>;
  /** Get PR review comments */
  getPRComments(repoName: string, prNumber: number): Promise<ReviewComment[]>;
  /** Get file content from a branch */
  getFileContent(repoName: string, branch: string, path: string): Promise<string | null>;
  /** Get PR state */
  getPRState(repoName: string, prNumber: number): Promise<"open" | "closed" | "merged">;
  /** Get all open PRs */
  getOpenPRs(repoName: string): Promise<PR[]>;
}

interface FileChange {
  path: string;
  content: string;
  operation: "create" | "update" | "delete";
}
```

### Fixture Repo Contents

The fixture repo should be a minimal but realistic TypeScript project:

```
test-fixture-repo/
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts           # Express app entry
│   ├── routes/
│   │   └── users.ts       # Simple CRUD — planner targets this
│   └── utils/
│       └── helpers.ts
├── tests/
│   └── users.test.ts      # Basic existing tests
└── README.md
```

This gives the planner something to read, the coder something to modify, and the reviewer something to review. It's small enough that agent context isn't a problem, but real enough that the agents produce meaningful output.

### Gitea Users

Two Gitea users, created during test setup:

| User | Purpose |
|---|---|
| `agent-bot` | Used by all agent operations (create branches, PRs, reviews) |
| `human-reviewer` | Used by fixtures to simulate human review actions |

The human review polling detects reviews from users other than `agent-bot` as human reviews.

### Cleanup Strategy

**Between scenarios:** `cleanRepo()` resets the repo. This means:
1. Hard reset `main` to the fixture commit
2. Delete all branches except `main`
3. Close all open PRs
4. Delete all reviews/comments

This takes <1 second via Gitea API. No Docker restart needed.

**Between phases:** Full Gitea reset if needed (delete and recreate the container). Shouldn't be necessary if cleanup is reliable.

---

## 5. Per-Phase Test Strategy

### Phase 0: Direct API Tests (No Orchestrator)

Phase 0 scenarios test raw Gitea API and SDK capabilities. No orchestrator, no mocks.

| Scenario | Test Method |
|---|---|
| P0-S1, P0-S2 | QA agent calls `GiteaFixtures` methods directly, asserts Gitea state |
| P0-S3, P0-S4, P0-S5 | QA agent runs a small TS script that uses the Agent SDK, checks hook behavior |
| P0-E1 through P0-E4 | QA agent calls Gitea/SDK with specific inputs that trigger edge cases |

**No mocks needed.** Phase 0 is validating the building blocks.

### Phase 1: State Machine Tests (No Agents)

Phase 1 scenarios test the event log, state machine, and scheduler. No agents run — the QA agent injects events directly.

| Scenario | Test Method |
|---|---|
| P1-S1 through P1-S7 | QA agent imports orchestrator, calls `submitGoal`, then injects events (`task_completed`, `task_failed`, etc.) to drive the state machine. Uses `getGoal`, `getTask`, `getSchedulableTasks` for assertions. |
| P1-S3, P1-S4 | QA agent writes to a temp SQLite file, kills and restarts the orchestrator, compares state before/after. |
| P1-E1 through P1-E6 | QA agent injects invalid/edge-case events, asserts the state machine handles them correctly. |

**Test-specific interface for Phase 1:**

```typescript
interface Phase1TestAPI extends OrchestratorTestAPI {
  /** Directly inject an event into the log (bypasses normal flow — for state machine testing) */
  injectEvent(event: OrchestratorEvent): Promise<void>;

  /** Get the materialized state for field-by-field comparison */
  getFullState(): { goals: Goal[]; tasks: Task[] };

  /** Simulate a process crash and restart */
  crashAndRecover(dbPath: string): Promise<OrchestratorTestAPI>;
}
```

**Why `injectEvent`?** In Phase 1, there's no agent executor yet. The QA agent needs to simulate task completions, failures, and suspensions by writing events directly. This method appends to the event log and triggers the state machine — same as if the event came from a real agent.

`injectEvent` is removed (or hidden) once the full orchestrator + agent executor is integrated in Phase 2+. From that point, mock agents produce events through the normal flow.

### Phase 2: Wrapper Tests (Mock + Real Agents)

Phase 2 tests the agent wrapper, checkpointing, and suspend/resume. Most scenarios use mock agents. A few use real agents for SDK verification.

| Scenario | Test Mode | Rationale |
|---|---|---|
| P2-S1 | Mock | Deterministic tool call sequence, assert checkpoint data |
| P2-S2 | Mock | Script calls `request_info` at a specific point |
| P2-S3 | Mock | Script has many actions; pause is injected after a few |
| P2-S4 | Mock | Script is running; cancel is sent externally |
| P2-S5 | Real | Session resume depends on SDK behavior — must use real agent |
| P2-S6 | Mock (with stale sessionId) | Force fallback to history replay |
| P2-S7 | Mock | Script calls `escalate` |
| P2-S8 | Mock | Script calls `report_progress` mid-sequence |
| P2-S9 | Mock | Script has 15 tool calls, assert durable checkpoints at expected intervals |
| P2-E1 | Mock | Script includes `crash` action |
| P2-E2 | Mock | Pause sent during a "slow" action |
| P2-E3 | Mock | Not directly testable with mock (mock doesn't retry). Use real agent or skip. |
| P2-E4 | Mock | Script has zero tool calls, just `complete` |
| P2-E5 | Mock | Force SDK error on resume, assert fallback |
| P2-E6 | Mock | Script has 50 tool calls, ring buffer size = 20 |
| P2-E7 | Mock | Script calls `request_info` twice in sequence |

### Phase 3: Agent Role Tests (Mock + Real Agents)

Phase 3 tests agent roles and Gitea integration. Most use Gitea-aware mocks (mock LLM decisions, real Gitea side effects). A few scenarios must use real agents to validate prompts.

| Scenario | Test Mode | Rationale |
|---|---|---|
| P3-S1 | Real | Tests planner prompt quality against a real repo |
| P3-S2 | Mock | Force invalid DAG on first attempt, valid on second |
| P3-S3 | Real | Tests coder's ability to write real code and create a real PR |
| P3-S4 | Real | Tests reviewer's ability to approve a real PR |
| P3-S5 | Real | Tests reviewer's ability to find real issues |
| P3-S6 | Mock (Gitea-aware) | Mock coder creates branch + PR, mock reviewer requests changes, mock coder pushes fix |
| P3-S7 | Mock (Gitea-aware) + Fixture | Mock creates PR, fixture simulates human approval, assert orchestrator detects it |
| P3-S8 | Mock (Gitea-aware) + Fixture | Mock creates PR, fixture simulates human comments, assert new task created |
| P3-S9 | Mock | Script calls `request_info` |
| P3-E1 through P3-E8 | Mock | All edge cases are deterministically scriptable |

### Phase 4: Integration Tests (Mostly Mock, One Live Smoke Test)

Phase 4 tests the full orchestrator event loop. Mock agents for deterministic scenarios. One live smoke test for the full end-to-end.

| Scenario | Test Mode | Rationale |
|---|---|---|
| P4-S1 | **Live smoke test** | Full end-to-end with real agents + real Gitea. This is the "does it actually work" test. |
| P4-S2 | Mock (Gitea-aware) | Deterministic parallel task execution with predictable DAG |
| P4-S3 | Mock (Gitea-aware) | Scripted review rejection + address_review cycle |
| P4-S4 | Mock | Scripted `request_info` + resolution |
| P4-S5 | Mock | Scripted `escalate` |
| P4-S6 | Mock | Stall script (repeated failures) |
| P4-S7 | Mock | 3 simple scripts, pool size = 2 |
| P4-S8 | Mock | 2 running scripts, inject cancellation |
| P4-S9 | Mock | Submit goal with mixed states, inspect CLI output |
| P4-E1 through P4-E8 | Mock | All edge cases are deterministically scriptable |

### Phase 5: Crash and Recovery Tests (Mock Agents)

Phase 5 tests crash recovery. All use mocks — you need deterministic state to verify recovery correctness.

| Scenario | Test Mode | Rationale |
|---|---|---|
| P5-S1 | Mock | 2 scripts running, drain, verify completion |
| P5-S2 | Mock | Long script running, drain with short timeout, verify suspension |
| P5-S3 | Mock | Script running, kill process, restart, verify resume |
| P5-S4 | Mock | Script suspended, kill process, restart, verify pending request preserved |
| P5-S5 | Mock | Event logged, kill before dispatch, restart, verify dispatch happens |
| P5-S6 | **Live smoke test** | Full end-to-end, including Gitea |
| P5-E1 through P5-E6 | Mock | All edge cases need deterministic preconditions |

**Crash simulation:**

```typescript
// The QA agent uses crashAndRecover to simulate process death
const dbPath = api.getDbPath();
const seqBefore = api.getEventSeq();

// Orchestrator is running, tasks in flight...
api.stop();  // hard stop, no drain

// Restart from the same database
const recoveredApi = await Orchestrator.fromRecovery(dbPath, {
  agentExecutor: new MockAgentExecutor(),
  giteaClient: new GiteaClient(giteaUrl),
});

// Assert state matches expectations
const goals = recoveredApi.getGoal(goalId);
assert(goals.status === expectedStatus);
```

---

## 6. Test Runner Structure

The QA agent doesn't need a test framework — it's an agent that calls the API and makes assertions. But the test suite should be organized for it:

```
tests/
├── fixtures/
│   ├── gitea-setup.ts          # GiteaFixtures implementation
│   ├── fixture-repo/           # Initial repo contents
│   └── mock-scripts/           # Pre-built MockBehaviorScripts for common patterns
├── phase0/
│   ├── gitea-api.test.ts       # P0-S1, P0-S2, P0-E1, P0-E2
│   └── sdk-verification.test.ts # P0-S3, P0-S4, P0-S5, P0-E3, P0-E4
├── phase1/
│   ├── event-log.test.ts       # P1-S1, P1-E1
│   ├── state-machine.test.ts   # P1-S1, P1-S5, P1-S6, P1-E5, P1-E6
│   ├── dag-scheduler.test.ts   # P1-S2, P1-S7, P1-E2, P1-E3
│   └── crash-recovery.test.ts  # P1-S3, P1-S4, P1-E4
├── phase2/
│   ├── wrapper-lifecycle.test.ts # P2-S1, P2-E4
│   ├── suspension.test.ts       # P2-S2, P2-S3, P2-S7, P2-E7
│   ├── cancel.test.ts           # P2-S4
│   ├── resume.test.ts           # P2-S5, P2-S6, P2-E5
│   ├── checkpoints.test.ts      # P2-S8, P2-S9, P2-E1, P2-E2, P2-E6
│   └── pause.test.ts            # P2-S3, P2-E3
├── phase3/
│   ├── planner.test.ts          # P3-S1, P3-S2, P3-E1
│   ├── coder.test.ts            # P3-S3, P3-S9, P3-E2, P3-E7
│   ├── reviewer.test.ts         # P3-S4, P3-S5, P3-E3
│   ├── review-cycle.test.ts     # P3-S6, P3-E4, P3-E8
│   └── human-review.test.ts     # P3-S7, P3-S8, P3-E5, P3-E6
├── phase4/
│   ├── e2e-mock.test.ts         # P4-S2 through P4-S9, P4-E1 through P4-E8
│   └── e2e-live.test.ts         # P4-S1 (live smoke test)
├── phase5/
│   ├── drain.test.ts            # P5-S1, P5-S2
│   ├── crash-recovery.test.ts   # P5-S3, P5-S4, P5-S5, P5-E1 through P5-E6
│   └── e2e-live.test.ts         # P5-S6 (live smoke test)
└── helpers/
    ├── assertions.ts            # Common assertion helpers
    ├── mock-scripts.ts          # MockBehaviorScript builders
    └── wait.ts                  # waitForEvent, waitForStatus, etc.
```

### Test Execution Order

Tests are designed to run **per phase and in order**:

```bash
# Phase 0 — run after building Gitea client + SDK spike
npm run test:phase0

# Phase 1 — run after event log + state machine is built
npm run test:phase1

# Phase 2 — run after wrapper is built
npm run test:phase2

# etc.
```

Within a phase, scenarios can run in any order (each resets state). The QA agent can run all tests for a phase, or target a specific scenario by ID.

### Test Lifecycle (Per Scenario)

```
1. cleanRepo()                        — reset Gitea fixture repo
2. create orchestrator (in-memory DB)  — fresh state
3. register mock behaviors             — set up scripts for this scenario
4. execute scenario steps              — call OrchestratorTestAPI methods
5. wait for expected events/states     — synchronize with event loop
6. assert outcomes                     — check goals, tasks, events, checkpoints, Gitea state
7. dispose orchestrator                — clean shutdown
```

---

## 7. Assertion Helpers

Common assertion patterns the QA agent will need:

```typescript
// --- State assertions ---
function assertGoalStatus(api: OrchestratorTestAPI, goalId: string, expected: GoalStatus): void;
function assertTaskStatus(api: OrchestratorTestAPI, taskId: string, expected: TaskStatus): void;
function assertTaskCount(api: OrchestratorTestAPI, goalId: string, expected: number): void;

// --- Event log assertions ---
function assertEventSequence(api: OrchestratorTestAPI, goalId: string, expectedTypes: string[]): void;
function assertEventExists(api: OrchestratorTestAPI, type: string, filter?: Record<string, any>): void;
function assertNoEvent(api: OrchestratorTestAPI, type: string, filter?: Record<string, any>): void;

// --- Checkpoint assertions ---
function assertDurableCheckpointCount(api: OrchestratorTestAPI, taskId: string, min: number, max?: number): void;
function assertCheckpointHasSummary(api: OrchestratorTestAPI, taskId: string, seq: number): void;

// --- Gitea assertions ---
function assertPRMerged(fixtures: GiteaFixtures, repo: string, prNumber: number): Promise<void>;
function assertPROpen(fixtures: GiteaFixtures, repo: string, prNumber: number): Promise<void>;
function assertBranchExists(fixtures: GiteaFixtures, repo: string, branch: string): Promise<void>;
function assertFileOnMain(fixtures: GiteaFixtures, repo: string, path: string, contains?: string): Promise<void>;
function assertReviewCommentCount(fixtures: GiteaFixtures, repo: string, prNumber: number, expected: number): Promise<void>;

// --- Crash recovery assertions ---
function assertStateMatches(before: { goals: Goal[]; tasks: Task[] }, after: { goals: Goal[]; tasks: Task[] }): void;
```

---

## 8. Live Smoke Test Protocol

The live smoke tests (P4-S1, P5-S6) use real Claude agents and real Gitea. They are expensive and non-deterministic. Special handling:

1. **Run separately** from the mock test suite (`npm run test:smoke`)
2. **Longer timeouts** (5+ minutes per test)
3. **No assertion on agent output content** — only assert structural outcomes (PR exists, has commits, is merged, goal completed). The agent might write different code each run.
4. **Retry on flaky failures** (agent produces bad code, review loop doesn't converge) — up to 2 retries before marking as a real failure
5. **Cost tracking** — log API token usage per smoke test for budget monitoring

**Smoke test structure:**
```typescript
test("P4-S1: Live end-to-end", async () => {
  const api = createOrchestrator({ agentExecutor: new WrapperAgentExecutor(realConfig) });
  await fixtures.cleanRepo("test-fixture-repo");

  const goalId = await api.submitGoal(
    "Add email validation to the POST /users endpoint in src/routes/users.ts. Return 400 with message 'Invalid email format' if email is invalid.",
    "/repos/test-fixture-repo"
  );

  // Wait for completion with generous timeout
  const goal = await api.waitForGoalStatus(goalId, "completed", 300_000);

  // Structural assertions only
  const tasks = api.getGoalTasks(goalId);
  assert(tasks.every(t => t.status === "completed"));

  const events = api.getEventLog({ goalId });
  assertEventExists(api, "pr_merged", { goalId });

  // Verify code actually landed on main
  const content = await fixtures.getFileContent("test-fixture-repo", "main", "src/routes/users.ts");
  assert(content !== null);
  // Don't assert specific code content — agent may implement differently each time
}, 300_000);
```

---

## 9. Design Implications for the Orchestrator

Building the test harness is **not** extra work on top of the orchestrator — it shapes how the orchestrator is built. Specifically:

| Harness Need | Orchestrator Design Implication |
|---|---|
| `AgentExecutor` interface | Orchestrator takes an executor via constructor injection, never imports the wrapper directly |
| `injectEvent` (Phase 1) | Event log `append` is a public method, state machine `apply` is callable externally |
| `waitForEvent` / `waitForStatus` | Orchestrator emits events on an observable (EventEmitter or similar). The event loop already has these events — just expose them. |
| `setMockBehavior` | `MockAgentExecutor` holds a queue of scripts. The orchestrator doesn't need to know — it just calls `execute()`. |
| Per-scenario SQLite reset | Orchestrator accepts a database path/instance via constructor. In-memory DB for fast tests, file DB for crash tests. |
| `forceSnapshot` | Snapshot logic is a callable method, not just triggered by internal timers. |
| `getFullState` | Materialized state is queryable. This is already true if the state is in SQLite tables. |

None of these are test hacks. They're all good production architecture — dependency injection, observable events, configurable persistence. The test harness just ensures you build them from the start.
