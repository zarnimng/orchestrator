# Agent Orchestrator — POC Design

## Scope

**In one sentence:** Submit a coding goal → orchestrator decomposes it → agents implement, PR, review → human approves → merge → repeat until goal is done.

### What "Working" Means

1. User submits a natural-language coding goal against an existing local repo
2. Planner agent decomposes it into a task DAG
3. Orchestrator schedules tasks respecting dependency order
4. Coder agent implements a task on a branch, opens a Gitea PR
5. Reviewer agent reviews the PR, leaves inline comments
6. If comments → orchestrator creates a new `address_review` task (see design doc §6.1)
7. Human reviews in Gitea UI, approves or leaves more comments
8. On merge → orchestrator marks task complete, schedules next
9. Repeat until goal is done or blocked

### What We Build

| Component | POC Scope |
|---|---|
| **Orchestrator core** | Event loop, state machine, goal/task lifecycle |
| **Event log** | SQLite append-only log, snapshot + replay recovery |
| **Agent wrapper** | Checkpoint tiers, pause/cancel, suspend/resume |
| **Agent roles** | Planner, Coder, Reviewer |
| **Context passing** | Single-level summaries (pyramid-shaped interface, one zoom level) |
| **Gitea integration** | Branch, PR create, review comments, merge via API |
| **CLI** | Submit goals, inspect state, manual overrides |

### What We Skip (MVP Candidates)

- Pyramid multi-level summaries (interface is ready, just one level for now)
- Cross-goal context and shared context index
- Priority scoring beyond FIFO + explicit priority
- Auto-scaling agent pool (fixed size)
- Goal mutation / re-decomposition mid-flight
- Automatic relationship and conflict detection
- Web UI (CLI only)

### What We Stub (Interface Exists, Minimal Implementation)

- Quality gate on task output → format check only, no semantic validation
- Progress estimation → raw metrics only (tokens, time, tool calls)
- Context budget fitting → no budget algorithm, just cap at a token limit

---

## Stack

| Layer | Choice | Rationale |
|---|---|---|
| Language | TypeScript (strict) | Discriminated unions for message/state types, compile-time safety for complex state machine |
| Agent runtime | Claude Agent SDK (TS) | Hook injection, MCP tools, session resume, streaming |
| Git server | Gitea (Docker) | GitHub-compatible API, PR review UX, single container, zero external deps |
| Persistence | SQLite (via `better-sqlite3`) | Append-only event log + checkpoint store. Single file, queryable, zero infra. Sync API avoids async complexity for writes. |
| IPC (orch ↔ wrapper) | Child processes + IPC channel | Node's `child_process.fork()` with message passing. Single node = no need for sockets/HTTP. |
| CLI | Commander.js or similar | Goal submission, status inspection, manual pause/resume/cancel |
| Config | dotenv + typed config object | One config shape, validated at startup |

---

## Architecture

```
┌─────────────────────────────────────────────────────┐
│  CLI                                                │
│  goal submit / status / pause / cancel              │
└──────────────────────┬──────────────────────────────┘
                       │ (function calls — same process)
                       ▼
┌─────────────────────────────────────────────────────┐
│  Orchestrator                                       │
│                                                     │
│  ┌──────────┐ ┌──────────┐ ┌──────────────────────┐│
│  │ Event    │ │ Goal     │ │ Agent Pool Manager   ││
│  │ Loop     │ │ Registry │ │ (spawn/track/signal) ││
│  └──────────┘ └──────────┘ └──────────────────────┘│
│  ┌──────────┐ ┌──────────┐ ┌──────────────────────┐│
│  │ Scheduler│ │ Context  │ │ Resolution Queue     ││
│  │          │ │ Store    │ │ (INFO_REQ/ESCALATION)││
│  └──────────┘ └──────────┘ └──────────────────────┘│
└──────────────────────┬──────────────────────────────┘
                       │ (child_process.fork + IPC messages)
          ┌────────────┼────────────┐
          ▼            ▼            ▼
    ┌───────────┐┌───────────┐┌───────────┐
    │  Wrapper  ││  Wrapper  ││  Wrapper  │
    │  +Agent   ││  +Agent   ││  +Agent   │
    │ (Planner) ││ (Coder)   ││ (Reviewer)│
    └───────────┘└───────────┘└───────────┘
          │            │            │
          └────────────┼────────────┘
                       ▼
                 ┌───────────┐
                 │  Gitea    │
                 │ (Docker)  │
                 └───────────┘
```

### Key Simplification: In-Process Orchestrator

For POC, the orchestrator is a long-running Node process, not a separate service. The CLI calls orchestrator functions directly (or via a thin local socket for a detached daemon mode). This eliminates all serialization/networking complexity. The event-sourced log means we can move to a service architecture later without rewriting core logic.

---

## Data Model

### Core Types (Discriminated Unions)

```typescript
// --- Goal & Task Lifecycle ---

type GoalStatus = "submitted" | "decomposed" | "in_progress" | "completed" | "failed" | "abandoned";
type TaskStatus = "pending" | "assigned" | "in_progress" | "suspended" | "completed" | "failed" | "cancelled";

interface Goal {
  id: string;
  description: string;
  repoPath: string;              // local path to the target repo
  priority: number;
  status: GoalStatus;
  taskDag: TaskDAG;
  createdAt: Date;
  updatedAt: Date;
}

interface Task {
  id: string;
  goalId: string;
  type: "plan" | "code" | "review" | "address_review";
  description: string;
  status: TaskStatus;
  dependsOn: string[];           // task IDs
  assignedAgent: string | null;
  result: TaskResult | null;
  prNumber: number | null;       // Gitea PR number, if applicable
  branchName: string | null;
  reviewRound: number;           // 0 for initial code, increments per address_review
  createdAt: Date;
  updatedAt: Date;
}

interface TaskDAG {
  tasks: Map<string, Task>;
  edges: Array<{ from: string; to: string }>;
}

// --- Task Results (discriminated) ---

type TaskResult =
  | { type: "completed"; output: string; summary: string; checkpoint: DurableCheckpoint }
  | { type: "suspended"; pendingRequest: PendingRequest | null; partialSummary: string; checkpoint: DurableCheckpoint; sessionId: string | null }
  | { type: "failed"; reason: string; checkpoint: DurableCheckpoint | null; error?: string };

// --- Messages (discriminated) ---

type OrchestratorEvent =
  | { type: "goal_submitted"; goal: Goal }
  | { type: "goal_decomposed"; goalId: string; dag: TaskDAG }
  | { type: "task_assigned"; taskId: string; agentId: string }
  | { type: "task_completed"; taskId: string; result: TaskResult }
  | { type: "task_suspended"; taskId: string; result: TaskResult }
  | { type: "task_failed"; taskId: string; result: TaskResult }
  | { type: "task_cancelled"; taskId: string; reason: string }
  | { type: "info_request"; taskId: string; request: PendingRequest }
  | { type: "info_resolved"; taskId: string; resolution: string }
  | { type: "pr_created"; taskId: string; prNumber: number; url: string }
  | { type: "pr_reviewed"; taskId: string; prNumber: number; approved: boolean; comments: ReviewComment[] }
  | { type: "pr_merged"; taskId: string; prNumber: number }
  | { type: "human_review_requested"; taskId: string; prNumber: number }
  | { type: "human_review_completed"; taskId: string; approved: boolean; comments: ReviewComment[] };

// --- Agent Pool ---

type AgentRole = "planner" | "coder" | "reviewer";
type AgentStatus = "idle" | "working" | "stalled" | "unreachable";

interface AgentSlot {
  id: string;
  role: AgentRole;
  status: AgentStatus;
  currentTaskId: string | null;
  pid: number | null;             // OS process ID of the wrapper
}
```

### Persistence Schema (SQLite)

```sql
-- Append-only event log (source of truth)
CREATE TABLE events (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT    NOT NULL DEFAULT (datetime('now')),
  type      TEXT    NOT NULL,
  payload   TEXT    NOT NULL   -- JSON-serialized OrchestratorEvent
);

-- Materialized state (rebuilt from events, queryable)
CREATE TABLE goals (
  id          TEXT PRIMARY KEY,
  status      TEXT NOT NULL,
  description TEXT NOT NULL,
  repo_path   TEXT NOT NULL,
  priority    INTEGER NOT NULL DEFAULT 0,
  dag_json    TEXT,            -- serialized TaskDAG
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE tasks (
  id             TEXT PRIMARY KEY,
  goal_id        TEXT NOT NULL REFERENCES goals(id),
  type           TEXT NOT NULL,
  description    TEXT NOT NULL,
  status         TEXT NOT NULL,
  depends_on     TEXT NOT NULL DEFAULT '[]',  -- JSON array of task IDs
  assigned_agent TEXT,
  result_json    TEXT,
  pr_number      INTEGER,
  branch_name    TEXT,
  review_round   INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

-- Durable checkpoints
CREATE TABLE checkpoints (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id         TEXT NOT NULL REFERENCES tasks(id),
  checkpoint_seq  INTEGER NOT NULL,
  timestamp       TEXT NOT NULL,
  agent_id        TEXT NOT NULL,
  session_id      TEXT,
  elapsed_seconds REAL NOT NULL,
  tool_calls      INTEGER NOT NULL,
  tokens_used     INTEGER,
  summary         TEXT,          -- semantic summary if available
  message_history BLOB,          -- serialized conversation for replay
  metadata_json   TEXT,          -- tool histograms, etc.
  UNIQUE(task_id, checkpoint_seq)
);

-- Snapshots for fast recovery
CREATE TABLE snapshots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp  TEXT NOT NULL,
  state_json TEXT NOT NULL,      -- full materialized state
  event_seq  INTEGER NOT NULL    -- events up to this seq are reflected
);
```

---

## Agent Roles

### Planner

**Input:** Goal description + repo structure (file tree, key files at summary level)
**Output:** A structured task DAG as JSON — list of tasks with types, descriptions, dependencies, and suggested branch names.
**Tools:** File read (to understand repo structure), no write access.

The planner's output is validated by the orchestrator: DAG must be acyclic, all dependencies reference valid task IDs, every task has a type the system knows how to handle. See design doc §6.2 for validation rules and retry behavior.

### Coder

**Input:** Task description + relevant context (planner's rationale, dependency outputs, repo structure)
**Tools:** Full file system access (scoped to repo), bash (scoped), Gitea API (via injected MCP tools: `create_branch`, `commit_files`, `create_pr`)
**Output:** A Gitea PR. The agent's final text response is the PR description / summary of changes.

The coder also gets the three coordination tools (`request_info`, `escalate`, `report_progress`).

### Reviewer

**Input:** PR diff (fetched via Gitea API), task description, coding standards (if any)
**Tools:** Gitea API (via injected MCP tools: `get_pr_diff`, `post_review_comment`, `approve_pr`, `request_changes`), file read (to check context beyond the diff)
**Output:** Either `approve` or `request_changes` with inline comments.

If `request_changes` → orchestrator creates a new `address_review` task assigned to a Coder agent (see design doc §6.1). This is a new task, not a resume.

### Human Review (Not an Agent)

After the Reviewer agent approves, the orchestrator:
1. Posts a summary comment on the PR tagging it as "agent-reviewed, awaiting human approval"
2. Creates a `human_review_requested` event
3. The task enters a `SUSPENDED` state (pending: human review)

The orchestrator polls the Gitea API (or uses webhooks if available) to detect:
- Human approves → merge PR, mark task complete
- Human leaves comments → create new `address_review` task with those comments

---

## End-to-End Flow (Concrete Example)

**Goal:** "Add input validation to the /users API endpoint. Validate email format, require name field, return proper 400 errors with descriptive messages."

```
1. GOAL_SUBMITTED
   └─ Orchestrator creates goal, schedules planner task

2. PLANNER runs
   └─ Reads repo, finds routes/users.ts, existing tests, etc.
   └─ Produces DAG:
      Task A: "Implement validation middleware" (code) — no deps
      Task B: "Add unit tests for validation" (code) — depends on A
      Task C: "Update API docs" (code) — depends on A

3. GOAL_DECOMPOSED → Orchestrator validates DAG, schedules Task A

4. CODER runs Task A
   └─ Creates branch: feat/user-validation
   └─ Implements validation in routes/users.ts
   └─ Creates PR #1 via Gitea API
   └─ PR_CREATED event

5. REVIEWER runs on PR #1
   └─ Fetches diff, analyzes
   └─ Posts 2 inline comments (missing edge case, naming nit)
   └─ PR_REVIEWED { approved: false, comments: [...] }

6. Orchestrator creates ADDRESS_REVIEW task (new task, not resume — §6.1)
   └─ CODER runs, reads comments, pushes fixes to same branch
   └─ Updates PR

7. REVIEWER re-reviews
   └─ PR_REVIEWED { approved: true }

8. HUMAN_REVIEW_REQUESTED
   └─ Human sees PR in Gitea, reviews, approves

9. PR_MERGED → Task A completed
   └─ Orchestrator schedules Task B and Task C (both unblocked)

10. Tasks B and C run in parallel (2 coder agents)
    └─ Each creates its own branch + PR off main (which now has A merged)
    └─ Same review cycle for each

11. All tasks complete → GOAL_COMPLETED
```

---

## Phased Build Plan

### Phase 0: Project Skeleton + Gitea + SDK Verification (Day 1)

**Build:**
- [ ] Init TypeScript project (strict mode, ESM, path aliases)
- [ ] Define all types from Data Model section (compile = validate your thinking)
- [ ] Docker Compose with Gitea (single container, SQLite backend)
- [ ] Gitea API client: create branch, create PR, post comment, post review, merge
- [ ] TS Agent SDK spike: verify hook injection (PreToolUse, PostToolUse) and custom MCP tool registration work as expected

**Assumption:** Target repos already exist in Gitea. Repo creation is a one-time manual setup, not automated.

**Exit criterion:** All scenarios pass. SDK verification confirms hooks and MCP tools work in TypeScript.

**Scenarios:**

| ID | Scenario | Steps | Expected Outcome |
|---|---|---|---|
| P0-S1 | Gitea PR lifecycle | Create branch on existing repo → commit a file → open PR → post inline review comment → approve → merge | PR is merged, main branch contains the committed file |
| P0-S2 | Gitea review-with-comments | Open PR → submit review with `request_changes` + 2 inline comments → push new commit → re-review → approve | Both review rounds visible in Gitea UI, final state is approved |
| P0-S3 | SDK hook injection | Run a trivial agent with PreToolUse and PostToolUse hooks registered → agent makes 3+ tool calls | Both hooks fire on every tool call, hook receives tool name and input, hook can return deny decision |
| P0-S4 | SDK MCP tool registration | Register a custom MCP tool (`echo_test`) → run agent with prompt that triggers the tool | Agent calls the custom tool, receives the return value, incorporates it into response |
| P0-S5 | SDK hook denial | PreToolUse hook denies a specific tool call | Agent sees denial message, produces text response instead of retrying indefinitely |

**Edge cases:**

| ID | Edge Case | Expected Behavior |
|---|---|---|
| P0-E1 | Gitea API returns 409 (conflict on merge) | API client surfaces structured error, not a raw HTTP exception |
| P0-E2 | Gitea API returns 404 (repo/branch doesn't exist) | API client returns typed "not found" result |
| P0-E3 | SDK session_id returned from init | Verify session_id is accessible from the streaming interface — required for resume in Phase 2 |
| P0-E4 | SDK hook on long-running tool | If the agent runs a slow bash command, verify PostToolUse still fires after completion (not dropped) |

**Go/no-go gate:** If P0-S3, P0-S4, or P0-S5 fail, evaluate whether the TS SDK gap is fixable or if a pivot to Python SDK is needed. This decision must happen on Day 1 before proceeding.

---

### Phase 1: Event Log + State Machine (Days 2–3)

**Build:**
- [ ] SQLite setup with `better-sqlite3`
- [ ] Event log: append, read, replay
- [ ] Materialized state: goals table, tasks table, rebuild from events
- [ ] Snapshot: write snapshot, recover from snapshot + replay
- [ ] Goal state machine: submitted → decomposed → in_progress → completed/failed
- [ ] Task state machine: pending → assigned → in_progress → suspended → completed/failed
- [ ] DAG scheduler: given a goal's DAG and current task states, return schedulable tasks
- [ ] DAG validation: acyclic check, valid refs, known types, root node exists

**Exit criterion:** All scenarios pass, including crash recovery round-trip.

**Scenarios:**

| ID | Scenario | Steps | Expected Outcome |
|---|---|---|---|
| P1-S1 | Goal lifecycle happy path | Submit goal → add DAG → assign task → complete task → complete all tasks | Goal transitions: submitted → decomposed → in_progress → completed |
| P1-S2 | Task dependency scheduling | Create DAG: A (no deps), B (depends A), C (depends A), D (depends B+C) → query schedulable | Initially only A is schedulable. After A completes, B and C. After both, D. |
| P1-S3 | Crash recovery from log | Submit goal, advance 3 tasks to various states → kill process → restart → query state | Recovered state matches pre-crash state exactly (field-by-field comparison) |
| P1-S4 | Crash recovery from snapshot + log tail | Write snapshot at event 10, append events 11–15 → kill → restart | State reflects all 15 events |
| P1-S5 | Task suspension and resume | Task goes in_progress → suspended (with pending request) → resolved → in_progress → completed | All state transitions recorded in event log, task status correct at each step |
| P1-S6 | Goal failure propagation | DAG with A → B → C. Task B fails. | Goal status transitions to failed. Task C remains pending (never scheduled). |
| P1-S7 | DAG validation — planner retry | Submit invalid DAG (cyclic) → validator rejects → submit valid DAG | First DAG rejected with error message. Second DAG accepted. Goal transitions to decomposed. |

**Edge cases:**

| ID | Edge Case | Expected Behavior |
|---|---|---|
| P1-E1 | Duplicate event replay | Replaying the same event twice does not corrupt state (idempotent application) |
| P1-E2 | Empty DAG | Planner produces DAG with zero tasks → validation rejects |
| P1-E3 | Self-referencing dependency | Task A depends on A → validation rejects |
| P1-E4 | Snapshot with no subsequent events | Recovery from snapshot alone (no log tail) produces correct state |
| P1-E5 | Concurrent goal submissions | Two goals submitted before either is decomposed → both tracked independently |
| P1-E6 | Task completed out of dependency order | Event log receives task_completed for a task whose dependency isn't done → state machine rejects / logs error |

---

### Phase 2: Agent Wrapper + Checkpointing (Days 4–6)

**Build:**
- [ ] Agent wrapper as child process (fork)
- [ ] IPC message protocol between orchestrator and wrapper
- [ ] Hook registration (PreToolUse, PostToolUse)
- [ ] In-memory ring buffer checkpoints
- [ ] Durable checkpoint writes to SQLite (condition-triggered)
- [ ] MCP tool injection: `request_info`, `escalate`, `report_progress`
- [ ] Pause enforcement: deny tools after pause signal, capture final text
- [ ] Cancel: kill process, recover last checkpoint
- [ ] Result types: TaskCompleted, TaskSuspended, TaskFailed
- [ ] Resume flow: session resume with fallback to history replay

**Exit criterion:** All scenarios pass, including both resume paths.

**Scenarios:**

| ID | Scenario | Steps | Expected Outcome |
|---|---|---|---|
| P2-S1 | Normal completion | Dispatch task to wrapper → agent makes 5+ tool calls → completes | Wrapper returns `TaskCompleted` with result text and final checkpoint. Durable checkpoints exist in SQLite. |
| P2-S2 | Agent-initiated suspension (request_info) | Agent calls `request_info` mid-task | Wrapper returns `TaskSuspended` with pending request payload and partial summary. Agent process has exited. |
| P2-S3 | Orchestrator-initiated pause | Send PAUSE signal while agent is working | Agent's next tool call is denied. Agent produces summary text. Wrapper returns `TaskSuspended` with no pending request. |
| P2-S4 | Hard cancel | Send CANCEL signal while agent is working | Agent process terminates. Wrapper returns `TaskFailed` with reason "cancelled" and last durable checkpoint. |
| P2-S5 | Resume via session ID | Suspend a task → resume with session_id | Agent continues from where it left off with access to prior conversation context |
| P2-S6 | Resume via history replay | Suspend a task → resume with session_id=null (or expired) | Agent starts fresh but receives the partial summary and resolved info in prompt. Produces correct continuation. |
| P2-S7 | Escalation | Agent calls `escalate` | Same behavior as P2-S2 but pending request is typed as ESCALATION |
| P2-S8 | Report progress | Agent calls `report_progress` mid-task | Tool returns acknowledged, agent continues working. Summary appears in next durable checkpoint. |
| P2-S9 | Durable checkpoint triggers | Agent makes 10+ tool calls | Durable checkpoints written at expected intervals (every N calls, or on failure, or on budget threshold) |

**Edge cases:**

| ID | Edge Case | Expected Behavior |
|---|---|---|
| P2-E1 | Agent crashes mid-tool-call | Wrapper detects process exit, returns `TaskFailed` with last durable checkpoint |
| P2-E2 | Pause signal arrives during tool execution | Signal is noticed on next PostToolUse. Current tool call completes, then denial kicks in. |
| P2-E3 | Agent retries after tool denial | All subsequent tool calls are also denied. Agent eventually produces text. `maxTurns` is safety valve. |
| P2-E4 | Agent never calls any tools (immediate text response) | Wrapper returns `TaskCompleted` with result. No checkpoints beyond the initial one. |
| P2-E5 | Session resume fails (SDK error) | Wrapper catches error, falls back to history replay automatically |
| P2-E6 | Ring buffer overflow | Buffer holds last N checkpoints. Oldest entries are evicted. No crash, no data loss for durable tier. |
| P2-E7 | Multiple request_info calls in same run | Second call is denied (pause already requested after first). Agent summarizes and exits. |

---

### Phase 3: Agent Roles + Gitea Tools (Days 7–9)

**Build:**
- [ ] System prompts for Planner, Coder, Reviewer
- [ ] Planner: reads repo, outputs structured DAG JSON
- [ ] Planner output validation (acyclic, valid refs, known types)
- [ ] Coder MCP tools: `create_branch`, `commit_files`, `create_pr` (wrapping Gitea API)
- [ ] Reviewer MCP tools: `get_pr_diff`, `post_review_comment`, `submit_review`
- [ ] Address-review task creation from review comments (new task per §6.1)
- [ ] Human review polling: watch Gitea API for approval/comments on "awaiting human" PRs
- [ ] Context assembly: build prompt with task description + dependency outputs + repo structure
- [ ] Review round tracking and max-rounds enforcement

**Exit criterion:** Each agent role works in isolation against a real Gitea instance. All scenarios pass.

**Scenarios:**

| ID | Scenario | Steps | Expected Outcome |
|---|---|---|---|
| P3-S1 | Planner produces valid DAG | Point planner at a small repo + goal description | Returns valid JSON DAG. Passes orchestrator validation. Tasks have sensible descriptions and correct dependency structure. |
| P3-S2 | Planner retries on invalid output | Planner produces invalid DAG (mock/force bad output) → orchestrator rejects → planner retries with error feedback | Second attempt produces valid DAG. Retry count tracked. |
| P3-S3 | Coder creates PR | Give coder a task description + repo context | Creates branch, makes commits, opens PR in Gitea. PR diff reflects the described changes. |
| P3-S4 | Reviewer approves clean PR | Point reviewer at a well-written PR | Reviewer calls `approve_pr`. No inline comments. |
| P3-S5 | Reviewer requests changes | Point reviewer at a PR with obvious issues | Reviewer calls `request_changes` with specific inline comments on relevant lines. |
| P3-S6 | Address-review cycle | Reviewer requests changes → orchestrator creates `address_review` task → coder addresses comments → pushes to same branch | PR updated with new commits. Review comments addressed. |
| P3-S7 | Human review — approve | Agent-reviewed PR awaiting human → human approves in Gitea UI | Orchestrator detects approval via polling, merges PR, marks task complete. |
| P3-S8 | Human review — request changes | Agent-reviewed PR awaiting human → human leaves inline comments in Gitea UI | Orchestrator detects comments, creates new `address_review` task with human's comments. |
| P3-S9 | Coder calls request_info | Coder realizes it needs info not in context → calls `request_info` | Task suspends. Pending request captured. Partial work (branch + any commits) preserved. |

**Edge cases:**

| ID | Edge Case | Expected Behavior |
|---|---|---|
| P3-E1 | Planner produces DAG with unknown task type | Validation rejects. Error message specifies the unknown type. Retry triggered. |
| P3-E2 | Coder fails to create branch (name conflict) | Coder's tool returns error. Agent adapts (tries different name) or escalates. |
| P3-E3 | Reviewer has no comments but doesn't explicitly approve | Treated as approval (no `request_changes` = pass). |
| P3-E4 | Max review rounds reached | After 3 `address_review` rounds on same PR → task escalates to human with full context instead of another agent round. |
| P3-E5 | Human review polling finds no changes | Poll returns same state → no action. No spurious events. |
| P3-E6 | Human both approves AND leaves comments | Treat as approval (approval takes precedence). Comments logged but no `address_review` created. |
| P3-E7 | Coder creates PR but Gitea is temporarily unreachable | Tool call fails. Checkpoint captured. Agent retries or escalates depending on error type. |
| P3-E8 | Planner produces DAG where all tasks touch the same files | Validation passes (scheduling concern, not DAG validity). Orchestrator serializes these tasks (detected at scheduling time or via merge conflict). |

---

### Phase 4: Orchestrator Event Loop + Integration (Days 10–12)

**Build:**
- [ ] Main event loop: wait for events, evaluate state, dispatch work
- [ ] Agent pool manager: track slots, assign tasks, handle results
- [ ] Full lifecycle: goal submit → plan → code → review → address review → human review → merge → next task
- [ ] Suspension/resume integration: info requests trigger suspension, resolution triggers resume
- [ ] Stall detection: flag agents with repeated failures or timeout
- [ ] CLI: `goal submit <description> --repo <path>`, `goal status <id>`, `goal list`, `task list <goal-id>`, `pause <task-id>`, `cancel <goal-id>`

**Exit criterion:** Full end-to-end flow completes on a real repo with human review in Gitea. All scenarios pass.

**Scenarios:**

| ID | Scenario | Steps | Expected Outcome |
|---|---|---|---|
| P4-S1 | Happy path end-to-end | Submit coding goal → orchestrator plans → codes → reviews → human approves → merges → schedules next → all tasks complete | Goal reaches `completed`. All PRs merged. Code changes present in repo main branch. Event log captures full lifecycle. |
| P4-S2 | Multi-task DAG with parallelism | Goal decomposes into: A (no dep), B (dep A), C (dep A), D (dep B+C) | A executes first. B and C execute in parallel after A merges. D executes after both. |
| P4-S3 | Review rejection loop | Coder's PR gets rejected by reviewer → address_review → reviewer approves → human approves | Two coding tasks in event log (original + address_review). Single PR with multiple commits. |
| P4-S4 | Agent info request mid-task | Coder calls `request_info` → orchestrator resolves from context store → resumes task | Task suspends, then resumes with resolved info. Agent continues and completes. |
| P4-S5 | Agent escalation | Coder escalates with "conflicting requirements" → orchestrator cannot auto-resolve | Escalation logged. Task remains suspended. CLI shows escalation with blocker details. Manual resolution path available. |
| P4-S6 | Stall detection | Agent makes 10 consecutive failing tool calls | Agent marked as stalled. Task eligible for reassignment. Event logged. |
| P4-S7 | Pool exhaustion | 3 tasks schedulable, only 2 agent slots | 2 tasks assigned immediately. Third queued. When a slot frees up, third is dispatched. |
| P4-S8 | Goal cancellation mid-flight | Cancel goal while 2 tasks are in-progress | Both tasks receive CANCEL. Goal moves to `abandoned`. Partial work preserved in checkpoints. |
| P4-S9 | CLI status inspection | `goal status <id>` on a goal with mixed task states | Output shows goal status, each task's status, assigned agents, PR links, pending requests |

**Edge cases:**

| ID | Edge Case | Expected Behavior |
|---|---|---|
| P4-E1 | Planner fails after max retries | Goal transitions to `failed` with reason "decomposition failed". No orphaned tasks. |
| P4-E2 | Task completes but output validation fails | Task marked `failed`. Orchestrator may retry (up to max) or fail the goal. |
| P4-E3 | Agent process dies between tool calls | Wrapper detects exit. Task marked failed. Last durable checkpoint preserved. Orchestrator retries on a new agent. |
| P4-E4 | Two tasks complete simultaneously | Event loop processes both. Both trigger scheduling evaluation. No race conditions in state updates (SQLite serializes writes). |
| P4-E5 | Goal submitted with non-existent repo path | Validation fails at submission. Goal rejected with clear error. |
| P4-E6 | Merge conflict detected at PR creation | Orchestrator detects conflict, serializes the conflicting tasks (re-queue the later one to run after the first merges). |
| P4-E7 | Human never reviews (timeout) | No automatic timeout in POC — task stays suspended indefinitely. CLI shows "awaiting human review" with duration. (MVP: add configurable timeout + escalation.) |
| P4-E8 | Agent produces empty result | Validation catches empty output. Task marked failed. Retry triggered. |

---

### Phase 5: Hardening + Polish (Days 13–14)

**Build:**
- [ ] Graceful shutdown (drain protocol)
- [ ] Crash recovery test: kill orchestrator mid-execution, restart, verify it recovers
- [ ] Error handling: agent crashes, Gitea unavailable, invalid planner output
- [ ] Logging: structured logs for every event, queryable
- [ ] Config: agent pool size, checkpoint intervals, stall timeout, repo path defaults
- [ ] README + usage docs

**Exit criterion:** All crash and recovery scenarios pass. System is demoable end-to-end.

**Scenarios:**

| ID | Scenario | Steps | Expected Outcome |
|---|---|---|---|
| P5-S1 | Graceful shutdown | Start drain → 2 tasks in-flight → wait for completion (within timeout) → shutdown | Both tasks complete normally. Final snapshot written. Clean exit. |
| P5-S2 | Graceful shutdown with timeout | Start drain → task doesn't complete within timeout | Task suspended with checkpoint. Snapshot written. Process exits. On restart, task resumes. |
| P5-S3 | Crash recovery — task in-progress | Kill orchestrator while a coder agent is running | On restart: state recovered. Task was in_progress → check if agent process still alive (no) → resume from last durable checkpoint on new agent. |
| P5-S4 | Crash recovery — task suspended | Kill orchestrator while a task is suspended with pending request | On restart: suspended task with pending request still in queue. Resolution continues. |
| P5-S5 | Crash recovery — mid-scheduling | Kill orchestrator after event logged but before task dispatched | On restart: event replayed, scheduling evaluation re-runs, task gets dispatched. |
| P5-S6 | Full demo scenario | Submit a real coding goal → orchestrator handles full lifecycle → human reviews in Gitea → goal completes | End-to-end works. Event log is complete. CLI shows full history. |

**Edge cases:**

| ID | Edge Case | Expected Behavior |
|---|---|---|
| P5-E1 | Crash during event log write | Incomplete write → on recovery, last partial event is discarded. State consistent up to last complete event. |
| P5-E2 | Crash during snapshot write | Incomplete snapshot → on recovery, falls back to previous snapshot + log replay. |
| P5-E3 | Gitea unavailable on startup | Orchestrator starts in degraded mode. Tasks requiring Gitea are not scheduled. Warning logged. Retries Gitea connection periodically. |
| P5-E4 | Orphaned agent processes after crash | On recovery, orchestrator checks for running wrapper processes. Orphans are terminated. Tasks resumed from checkpoints. |
| P5-E5 | Corrupt SQLite database | Detection on startup (integrity check). If corrupt, attempt recovery from last good snapshot. If no snapshot, fail with clear error. |
| P5-E6 | Double-start prevention | Second orchestrator instance detects lock file / SQLite lock → refuses to start with clear error message |

---

## MVP Upgrade Path

The POC is designed so each component has a clean upgrade path:

| POC | MVP | What Changes |
|---|---|---|
| Single-level summaries | Pyramid multi-level | Add zoom levels to `ContextStore`, summary generation agent, budget-fitting algorithm. Interface already matches. |
| SQLite | Postgres | Swap `better-sqlite3` calls for `pg`. Schema is the same. Event log replay works identically. |
| Child process IPC | Message queue (Redis/NATS) | Replace `process.send()` with queue publish/subscribe. Message types are already serializable. |
| Fixed agent pool | Auto-scaling | Add pressure metric, scaling signal. `AgentSlot` already tracks what's needed. |
| CLI only | Web UI | Orchestrator exposes HTTP API (events are already structured). UI subscribes to event stream. |
| Single goal FIFO | Priority scoring | Add scoring function over goal fields. Scheduler interface already returns "next schedulable." |
| Local Gitea | GitHub | Swap Gitea API client for GitHub client. API is nearly identical (Gitea copies GitHub's API design). |
| No goal mutation | Re-decomposition | Add DAG diff logic. Event log already captures state needed for diff. |
| Hardcoded system prompts | Tunable/versioned prompts | Move prompts to config/DB. Agent roles are already parameterized by type. |
| Polling for human review | Webhooks | Gitea supports webhooks. Replace poll loop with webhook endpoint. Event types unchanged. |

---

## Critical Design Decisions for POC

**1. New task, not resume, for addressing reviews.**
When a reviewer leaves comments, the orchestrator creates a fresh `address_review` task rather than resuming the original coder's session. Full rationale in design doc §6.1.

**2. One branch per coding task, not per goal.**
Each task gets its own branch off `main`. After merge, subsequent tasks branch from the updated `main`. This avoids complex branch management and merge conflicts between parallel tasks. Trade-off: parallel coding tasks must not touch the same files. The planner should be prompted to avoid this, and the orchestrator can detect conflicts at PR creation time.

**3. Event sourcing from day 1.**
The event log is not optional infrastructure — it's the foundation. Every state transition goes through the log. This means crash recovery, debugging, and future features (audit trail, replay, undo) are built-in from the start. The cost is minimal: SQLite writes are fast, and the log is append-only.

**4. Orchestrator does not decompose — the Planner agent does.**
The orchestrator validates the DAG but doesn't generate it. Full rationale in design doc §6.2.

**5. Human review is a polling loop, not a webhook.**
For POC simplicity, the orchestrator polls Gitea's PR API every N seconds for PRs in "awaiting human" state. This avoids Gitea webhook configuration. MVP upgrades to webhooks.

---

## Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Planner produces bad DAGs (circular deps, wrong granularity) | Structural validation + rejection/retry with feedback. Start with simple goals to tune the prompt. |
| Coder agent writes code that doesn't compile/pass tests | Coder's tool set includes bash — prompt it to run tests before creating PR. Reviewer catches what's left. |
| Review loops don't converge (coder keeps failing to address comments) | Max review rounds per task (e.g., 3). After max → escalate to human with full context. |
| Session resume unreliable (SDK sessions expire quickly) | History replay is the tested fallback. Build and test that path first, treat session resume as an optimization. |
| Parallel tasks create merge conflicts | Planner prompted to create non-overlapping tasks. Orchestrator detects conflict at PR creation (Gitea will report it) and serializes conflicting tasks. |
| Agent SDK TypeScript API gaps vs Python | **Phase 0 gates this risk.** Verify hook injection and MCP tool registration work in TS SDK before any other work. If TS SDK is insufficient, pivot to Python early with minimal sunk cost. |
| Gitea Docker setup issues | Phase 0 validates the full Gitea API surface before any agent work begins. |
