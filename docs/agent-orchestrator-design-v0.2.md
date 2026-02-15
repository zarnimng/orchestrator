# Agent Orchestrator — System Design

**Version:** 0.2  
**Updated:** 2025-02-15  
**Changelog:**
- v0.1 — Initial design
- v0.2 — Added §6 (Resolved Design Decisions): review feedback spawns new tasks, not session resumes. Resolved decomposition authority (§7.1 Option A selected for POC). Added `address_review` task type.

## Core Principle

The orchestrator is **not** a super-agent. It is a dispatcher, referee, and bookkeeper. It should never do goal-work itself. Its job is to decompose, delegate, track, and recover.

---

## Accepted Constraints

These are deliberate boundaries of the system. They simplify the design and are not intended to be solved.

**C1. Tasks are independent and single-agent.** One agent works on one task at a time. No collaborative or pair-work tasks. If a problem requires collaboration, it must be decomposed into independent subtasks with explicit handoffs mediated by the orchestrator.

**C2. Tasks produce discrete, summarizable artifacts.** Every task output must be a document-like artifact that the pyramid summary system can compress. Side-effect-only tasks (deploy, notify, configure) must still produce a result artifact â€” at minimum, a structured confirmation of what was done and what state changed.

**C3. Task duration is roughly bounded.** The system assumes tasks complete within a predictable time window. The heartbeat and checkpoint mechanisms are calibrated to this assumption. Tasks with unbounded duration must be broken into bounded phases before entering the system.

---

## 1. Goal Management

### Goal Lifecycle

```
SUBMITTED â†’ DECOMPOSED â†’ IN_PROGRESS â†’ BLOCKED â†’ COMPLETED / FAILED / ABANDONED
```

Every goal enters as a high-level intent. The orchestrator's first job is **decomposition**: break a goal into a DAG (directed acyclic graph) of tasks with explicit dependency edges. Goals don't become `IN_PROGRESS` until decomposition is validated.

### Task Lifecycle

Tasks have their own lifecycle, distinct from goals:

```
PENDING â†’ ASSIGNED â†’ IN_PROGRESS â†’ COMPLETED / FAILED
                         â†•
                     SUSPENDED
```

A task enters `SUSPENDED` when the agent cannot continue without external resolution â€” missing information, an unresolvable blocker, or an orchestrator-initiated pause. Suspension is not failure. The task retains its checkpoint state and can be resumed when the blocking condition is resolved.

**Key distinction:** `SUSPENDED` is a task state, not an agent state. When a task suspends, the agent exits and its resources return to the pool. The orchestrator tracks the suspended task's pending request and is responsible for resolving it and scheduling resumption.

Suspended tasks carry a **pending request** (an `INFO_REQUEST` or `ESCALATION`) that enters the orchestrator's resolution queue. Suspended tasks are not passive â€” they require active orchestrator attention.

### Goal Registry

A single, authoritative registry holds all goals. Each goal entry contains:

- **ID, description, priority, deadline** (if any)
- **Task DAG** â€” the decomposed work graph
- **Status** â€” aggregate of child task statuses
- **Context snapshot ID** â€” pointer to the goal's accumulated context (see Â§4)
- **Owner** â€” who/what submitted the goal
- **Blocked-by** â€” references to other goals or external dependencies

### Priority & Scheduling

Goals are ranked by a **priority score** that combines:

1. Explicit priority (user-assigned)
2. Deadline pressure (time-decay urgency)
3. Downstream impact (how many other goals depend on this one)

The orchestrator re-evaluates priority on every significant event (task completion, failure, new goal arrival, external signal). This is a **pull-based** model â€” the scheduler doesn't push work on a timer, it reacts to state changes.

### Key Design Decision

**Goals are mutable.** A running goal can be re-decomposed mid-flight if new information arrives. The orchestrator diffs the old and new task DAGs, preserves completed work, and only re-dispatches what changed. This is critical for long-running goals where the problem shape evolves.

---

## 2. Agent Pool Management

### Agent Model

Each agent in the pool is stateless between assignments. An agent is characterized by:

- **Capability tags** â€” what kinds of tasks it can handle (research, code, analysis, etc.)
- **Current assignment** â€” at most one task at a time (simplifies reasoning)
- **Status** â€” `IDLE`, `WORKING`, `STALLED`, `UNREACHABLE`
- **Performance history** â€” rolling metrics on task completion rate, quality, speed

Agent status tracks the agent's availability, not task progress. An agent is `WORKING` when it has an active process; it returns to `IDLE` when that process ends, regardless of whether the task completed, failed, or suspended.

### Agent Wrapper

Agents do not run as bare processes. Each agent is managed by a **wrapper layer** that mediates between the orchestrator and the underlying agent runtime. The wrapper is responsible for:

- **Lifecycle management** â€” starting, monitoring, pausing, and terminating the agent process
- **Checkpoint capture** â€” extracting state at defined boundaries without agent awareness (see Agent Supervision below)
- **Tool injection** â€” providing the agent with orchestrator-communication tools (`request_info`, `escalate`) as part of its available toolset
- **Pause enforcement** â€” intercepting agent activity to enforce orchestrator-initiated pauses
- **Message translation** â€” converting between the orchestrator's message protocol and the agent runtime's native interface

The wrapper is the boundary between the orchestrator's abstract protocol and the concrete agent implementation. All design decisions about checkpointing, suspension, and communication are enforced at this layer, keeping both the orchestrator and the agents simple. See the [Agent Checkpointing & Resume Implementation](./agent-checkpointing-impl.md) spec for wrapper details.

### Allocation Strategy

When a task becomes schedulable (all dependencies met), the orchestrator:

1. Filters pool by capability match
2. Prefers idle agents; if none, queues the task
3. Among idle candidates, selects by **affinity** â€” agents that recently worked on the same goal get preference because they may retain useful implicit context
4. Attaches the task's **context packet** (see Â§4) to the assignment

### Agent Supervision

The orchestrator does not trust agents blindly. Supervision is **infrastructure-driven** â€” the wrapper layer captures observability data as a side effect of agent execution, without requiring agent cooperation or awareness.

- **Heartbeat / liveness detection** â€” the wrapper monitors agent activity at natural execution boundaries (e.g., between tool calls). If no activity is observed within a configured window, the agent is marked `STALLED` and the task is eligible for reassignment. This is a passive observation, not an explicit heartbeat protocol â€” the agent never "sends" a heartbeat.

- **Progress checkpoints** â€” the wrapper captures checkpoint data at each execution boundary. Checkpoints include timing, cumulative resource consumption, and execution trace metadata. This data is the basis for liveness detection, progress estimation, and crash recovery. Checkpoints are captured at two tiers:
  - **In-memory** (every execution boundary) â€” used for liveness detection and stall monitoring. Cheap, ephemeral.
  - **Durable** (periodic or condition-triggered) â€” written to persistent storage for crash recovery and resume. Triggered by time intervals, resource thresholds, error conditions, or semantic milestones.

- **Semantic progress (optional)** â€” agents may voluntarily report progress through an injected tool. This is not required and nothing breaks if the agent never uses it. When provided, semantic summaries are attached to the next durable checkpoint and become part of the task's context.

- **Output validation** â€” when a task completes, the orchestrator runs a lightweight validation pass (format checks, constraint checks, optional quality gate) before marking it done.

### Progress Estimation

The orchestrator needs to estimate how far along a task is, primarily for the "let it finish if close" decision during external changes (see Â§8.3). Progress estimation is inherently imprecise. Rather than fabricating a percentage, the orchestrator tracks observable proxies:

- **Resource consumption vs. budget** â€” tokens spent, wall-clock time elapsed, relative to the task's allocated budget
- **Historical baselines** â€” average execution metrics for completed tasks of the same type, accumulated over time in performance history

These proxies inform scheduling decisions without pretending to know actual semantic progress. The system should start conservative (no estimation, just raw metrics) and add heuristics as real data accumulates.

### Scaling

The pool size is not fixed. The orchestrator tracks a **pressure metric** (queued tasks / idle agents). When pressure exceeds a threshold, it signals for more agents. When pressure drops, surplus agents are released. This is a recommendation signal â€” actual scaling depends on the runtime environment.

---

## 3. Communication

### Message Bus

All communication flows through a structured message bus. No direct agent-to-agent calls. This is non-negotiable â€” it gives the orchestrator full visibility and the ability to intercept, redirect, or replay messages.

### Message Types

| Type | Direction | Purpose |
|---|---|---|
| `TASK_ASSIGN` | Orchestrator â†’ Agent | Dispatch work with context packet |
| `TASK_RESULT` | Agent â†’ Orchestrator | Completed output + metadata |
| `TASK_FAIL` | Agent â†’ Orchestrator | Failure report with reason + partial work |
| `TASK_PAUSE` | Orchestrator â†’ Agent | Graceful stop: agent gets one final turn to summarize, then exits |
| `TASK_CANCEL` | Orchestrator â†’ Agent | Hard stop: agent process is terminated, recover from last checkpoint |
| `PROGRESS` | Wrapper â†’ Orchestrator | Infrastructure-captured checkpoint data (agent is unaware) |
| `INFO_REQUEST` | Agent â†’ Orchestrator | Agent needs information it doesn't have; triggers task suspension |
| `INFO_RESPONSE` | Orchestrator â†’ Agent | Delivered on task resume, not as an inline response |
| `GOAL_UPDATE` | External â†’ Orchestrator | Structured change: scope, constraint, priority, or cancellation |
| `ESCALATION` | Agent â†’ Orchestrator | Agent is stuck and needs intervention; triggers task suspension |

### Key Design Decision: Non-Blocking Agent Communication

`INFO_REQUEST` and `ESCALATION` are **non-blocking from the agent's perspective.** When an agent requests information or escalates a blocker:

1. The agent signals the request through an injected tool
2. The request is acknowledged immediately
3. The agent produces a partial summary of its progress so far
4. The agent exits cleanly
5. The task moves to `SUSPENDED` with the pending request attached
6. The agent returns to `IDLE`

The orchestrator resolves the request asynchronously â€” which may involve querying the context store, spawning a new task, or escalating to a human. Once resolved, the orchestrator resumes the suspended task by dispatching it to an available agent with the resolved information included in the context.

This design prevents pool starvation. An agent never blocks waiting for the orchestrator. The cost is one additional turn for the partial summary and one resume dispatch, but the agent's resources are freed immediately.

### Agent-to-Agent Communication

Agents never talk directly. If Agent A needs output from Agent B:

1. A sends `INFO_REQUEST` to orchestrator (A's task suspends, A returns to pool)
2. Orchestrator checks if B's relevant output already exists in the context store
3. If yes â†’ orchestrator resumes A's task with the information
4. If no â†’ orchestrator decides whether to (a) queue a new task to produce the information, (b) wait for B's current work to complete, or (c) route to a different agent. In all cases, A's task remains `SUSPENDED` until the information is available.

This prevents deadlocks, circular dependencies, and invisible information flows.

### Escalation Protocol

When an agent escalates:

1. Agent's task suspends, pending request enters the orchestrator's resolution queue
2. Orchestrator evaluates the blocker:
   - **Resolvable** (missing info, dependency not met) â†’ orchestrator resolves and resumes the task
   - **Ambiguous** (conflicting requirements, unclear goal) â†’ orchestrator escalates to the goal owner (human or upstream system)
   - **Unresolvable** (fundamental capability gap) â†’ task marked `FAILED`, orchestrator attempts alternative decomposition of the parent goal

### Suspension & Resume Protocol

Suspension and resume is a first-class orchestrator operation, not an edge case. It occurs in three scenarios:

1. **Agent-initiated** â€” agent calls `request_info` or `escalate`. Task suspends with a pending request.
2. **Orchestrator-initiated** â€” orchestrator sends `TASK_PAUSE` (e.g., due to a goal change). The wrapper enforces a graceful stop: the agent gets one final turn to summarize its progress, then the process exits.
3. **Failure recovery** â€” agent process crashes or becomes unreachable. Task is marked `SUSPENDED` and can be resumed from the last durable checkpoint.

**Resume** always follows the same pattern regardless of suspension cause:

1. Orchestrator assembles an updated context packet including: the resolved information (if applicable), the agent's partial summary from suspension, and any goal-level context changes that occurred while the task was suspended
2. Orchestrator dispatches the task to an available agent (not necessarily the same one) with the updated context
3. The new agent continues from where the previous one left off, using either session resumption (if the runtime supports it) or conversation history replay as a fallback

The checkpoint and resume mechanism is described in detail in the [Agent Checkpointing & Resume Implementation](./agent-checkpointing-impl.md) spec.

---

## 4. Context Management â€” Pyramid Summaries

This is the hardest problem. Most orchestrators fail here.

### The Problem

- Agents have limited context windows
- Goals accumulate context over time (research, partial results, decisions made, dead ends explored)
- Multiple goals may share overlapping context
- You can't dump everything into every agent call â€” it's wasteful, expensive, and degrades quality

### Core Idea: Zoom Levels, Not Fixed Summaries

Inspired by multi-resolution image formats (pyramid TIFFs, map tiles), every piece of context in the system exists at **multiple zoom levels** simultaneously. Instead of choosing between "full detail" and "one summary," you store a pyramid of progressively detailed representations and let the orchestrator pick the right zoom level per-item when assembling context.

### Context Architecture

```
â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
â”‚  FULL CONTEXT STORE (append-only log)                                â”‚
â”‚  Complete history of all events, decisions, artifacts per goal.      â”‚
â”‚  Source of truth. Never summarized, never pruned.                    â”‚
â”œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¤
â”‚  PYRAMID INDEX                                                       â”‚
â”‚  Every artifact / task result / decision stored with zoom levels:    â”‚
â”‚                                                                      â”‚
â”‚    Level 0  (~2-4 words)    "Competitor pricing analysis"            â”‚
â”‚    Level 1  (~8-16 words)   "Three competitors undercut us 20-40%   â”‚
â”‚                              by cutting support tiers"               â”‚
â”‚    Level 2  (~32-64 words)  Adds which products, which tiers,       â”‚
â”‚                              data sources, confidence levels         â”‚
â”‚    Level 3  (~128-256 words) Detailed breakdown per competitor       â”‚
â”‚    Level N  (full artifact)  The complete 2,000-word report          â”‚
â”‚                                                                      â”‚
â”‚  Each goal, each task result, each decision gets its own pyramid.    â”‚
â”œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¤
â”‚  TASK CONTEXT PACKET (assembled on-demand per agent assignment)      â”‚
â”‚  Mixed zoom levels selected by the orchestrator.                     â”‚
â”‚  High-zoom for the target task. Low-zoom for everything else.        â”‚
â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
```

### Pyramid Generation

Pyramids are built at two points:

**On task completion:**
When an agent returns a result, the orchestrator generates the pyramid for that result before storing it. This is a single pass â€” generate all zoom levels at once, from the full output down to the 2-word label. This is cheap relative to the cost of the task itself.

**On goal state change (periodic refresh):**
As a goal accumulates many task results, the orchestrator generates a **goal-level pyramid** that synthesizes across all child results. This is the expensive operation. It uses MapReduce:

1. **Map** â€” Generate/refresh pyramids for each task result in parallel (skip if already current)
2. **Cluster** â€” Group related results by their Level 0/1 representations (cheap since those are tiny)
3. **Reduce** â€” Synthesize cluster-level pyramids, then a single goal-level pyramid

The goal-level pyramid is regenerated (not appended) when significant new work completes. Old goal-level pyramids are replaced. The underlying task-level pyramids remain stable.

### Context Packet Assembly â€” The Zoom Algorithm

When the orchestrator needs to assign a task to an agent, it assembles a context packet by mixing zoom levels to fit the agent's context budget:

```
Given: Task T belonging to Goal G, with context budget B tokens

1. SURVEY PHASE
   Load ALL goals at Level 0 (~2-4 words each).
   Cost: ~200 words for 50 goals. Agent can now "see" everything.

2. RELEVANCE FILTER
   Identify which goals are relevant to Task T.
   - The parent goal G: always relevant
   - Goals sharing entities/concepts in the shared context index
   - Goals with explicit dependency edges to G

3. SELECTIVE ZOOM
   For each relevant item, pick a zoom level based on relevance:

   - Goal G's overall pyramid       â†’ Level 2-3 (~32-256 words)
   - Direct dependency artifacts    â†’ Level 3-N (high detail, possibly full)
   - Sibling tasks in Goal G        â†’ Level 1-2 (~8-64 words)
   - Related goals                  â†’ Level 1 (~8-16 words)
   - Everything else                â†’ stays at Level 0

4. BUDGET FIT
   Sum the token costs. If over budget:
   - Demote the lowest-relevance items one zoom level down
   - Repeat until within budget
   If under budget:
   - Promote the highest-relevance items one zoom level up
   - Repeat until budget is filled

5. PACK
   Assemble the final context packet with:
   - Task description, constraints, expected output format
   - The zoom-selected context, organized by relevance
   - Explicit markers showing which items can be "expanded"
     (agent can request deeper zoom via INFO_REQUEST)
```

### Agent-Driven Zoom (Drill-Down)

The context packet includes Level 0 labels for items that were not expanded. If an agent realizes mid-task that it needs more detail on something it can only see at Level 0-1, it sends an `INFO_REQUEST` to the orchestrator specifying the item and desired zoom level. The orchestrator responds with the expanded pyramid level â€” no new work needed, it's already pre-computed.

Note: because `INFO_REQUEST` triggers task suspension (see Â§3), a zoom drill-down is not free â€” it costs a suspension/resume cycle. For frequently-needed context, the orchestrator should learn to include it at a higher zoom level in future context packets for similar tasks. A future optimization could support inline resolution for pre-computed pyramid lookups without full suspension.

This is the "reversible" property: compression is never lossy from the agent's perspective. The agent can always drill back down. It just doesn't have to carry everything upfront.

### Cross-Goal Context

The orchestrator maintains a **shared context index** â€” a lightweight lookup mapping concepts and entities to the goals that have relevant information about them. This index is built from Level 0-1 pyramid entries (cheap to scan).

When assembling a context packet, the orchestrator queries this index to find relevant artifacts from other goals and includes them at the appropriate zoom level.

### Context Decay for Long-Running Goals

Long-running goals are where pyramids earn their keep:

- **Task-level pyramids are stable** â€” a completed task's pyramid never changes. This is the archive.
- **Goal-level pyramids are regenerated** â€” when the orchestrator refreshes a goal-level pyramid, it re-synthesizes from current task pyramids, naturally pruning dead ends and superseded decisions.
- **The refresh prompt asks:** "Given all completed work, what is still relevant to the remaining tasks in this goal?" Dead ends drop out of the goal-level pyramid but remain accessible in task-level pyramids if an agent needs to understand why a path was abandoned.
- **Staleness signal:** Task pyramids can be tagged with a freshness score. During context assembly, stale pyramids are demoted one zoom level (less detail = less noise from outdated info).

---

## 5. Session Management

### Orchestrator Lifecycle

The orchestrator is a **long-running process** with well-defined lifecycle states:

```
STARTING â†’ RUNNING â†’ DRAINING â†’ STOPPED
                       â†‘
                   RECOVERING
```

### Persistence Model

The orchestrator's state is **event-sourced**. Every state change (goal created, task assigned, result received, etc.) is written to a durable log before being applied in-memory. This means:

- The in-memory state can be reconstructed from the log at any time
- Crash recovery = replay the log from the last snapshot
- No state lives only in memory

### Planned Shutdown (Draining)

1. Orchestrator stops accepting new goals
2. Waits for in-flight tasks to reach a checkpoint or complete (with a timeout)
3. For tasks that don't checkpoint in time: saves their current state and marks them `SUSPENDED`
4. Writes a final state snapshot
5. Shuts down

### Crash Recovery

1. Orchestrator starts in `RECOVERING` state
2. Loads the latest snapshot + replays subsequent log entries
3. For each task that was `IN_PROGRESS` at crash time:
   - Attempt to resume from the last durable checkpoint (session resume if the agent runtime supports it, otherwise conversation history replay)
   - If the agent process is gone and no checkpoint exists â†’ mark task `FAILED`, re-queue for fresh execution
4. For each task that was `SUSPENDED` at crash time:
   - No agent-side recovery needed â€” the pending request is in the durable log
   - Re-evaluate: if the pending request was resolved before the crash, resume the task; otherwise, continue resolution
5. Re-evaluate all goal priorities (time may have passed)
6. Transition to `RUNNING`

### Does the Orchestrator Need to Restart?

**Yes, periodically, and by design.** Reasons:

- **Memory hygiene** â€” even with good context management, accumulated in-memory state grows. A clean restart from a snapshot keeps things lean.
- **Configuration updates** â€” new agent capabilities, changed scheduling policies, updated validation rules.
- **Self-healing** â€” if the orchestrator enters a degraded state (resource leaks, corrupted caches), a restart is the simplest fix.

The key insight: if the persistence model is solid, restarts are cheap. Design for them instead of trying to avoid them.

### Scheduled Maintenance Window

The orchestrator can schedule its own restarts during low-pressure periods (few in-flight tasks, no deadline-critical goals). It follows the draining protocol, restarts, recovers, and resumes â€” ideally invisible to goal owners.

---

## System Flow â€” Putting It Together

```
                    â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
   New Goal â”€â”€â”€â”€â”€â”€â”€â”€â–¶â”‚  ORCH.   â”‚â—€â”€â”€â”€ Agent Results
   Goal Updates â”€â”€â–¶ â”‚          â”‚â—€â”€â”€â”€ Checkpoints (from wrappers)
   External Signalsâ–¶â”‚          â”‚â—€â”€â”€â”€ Escalations
                    â””â”€â”€â”€â”€â”¬â”€â”€â”€â”€â”€â”˜
                         â”‚
              â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¼â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
              â–¼          â–¼          â–¼
        â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â” â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â” â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
        â”‚ Goal     â”‚ â”‚ Agent  â”‚ â”‚ Context    â”‚
        â”‚ Registry â”‚ â”‚ Pool   â”‚ â”‚ Store      â”‚
        â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜ â””â”€â”€â”€â”€â”€â”€â”€â”€â”˜ â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
                         â”‚
                    â”Œâ”€â”€â”€â”€â”´â”€â”€â”€â”€â”
                    â–¼         â–¼
               â”Œâ”€â”€â”€â”€â”€â”€â”€â” â”Œâ”€â”€â”€â”€â”€â”€â”€â”
               â”‚Wrapperâ”‚ â”‚Wrapperâ”‚ ...
               â”‚+Agent â”‚ â”‚+Agent â”‚
               â””â”€â”€â”€â”€â”€â”€â”€â”˜ â””â”€â”€â”€â”€â”€â”€â”€â”˜
```

**Steady-state loop:**

1. Event arrives (new goal, task result, heartbeat timeout, goal update, etc.)
2. Orchestrator updates the relevant registry/store
3. If event is a `GOAL_UPDATE` â†’ run change handling protocol (Â§8): classify change, assess blast radius, handle in-flight tasks, recover
4. If event is an `INFO_REQUEST` or `ESCALATION` from a suspended task â†’ add to resolution queue
5. Orchestrator evaluates: did any task become schedulable? did any pending request get resolved? did any goal change status? did any priority shift?
6. If tasks are schedulable â†’ assemble context packets â†’ dispatch to available agents via wrappers
7. If suspended tasks have resolved requests â†’ assemble resume context â†’ dispatch resume via wrappers
8. If goals changed status â†’ notify owners, check for cascading effects on other goals
9. Write all state changes to the durable log
10. Return to waiting for next event

---

## 6. Resolved Design Decisions

These decisions were made during POC design and are now part of the system's baseline behavior. Each includes the rationale and the alternatives that were considered.

---

### 6.1 Review Feedback Spawns New Tasks, Not Session Resumes

**Decision:** When a reviewer (agent or human) leaves comments on a task's output (e.g., a PR), the orchestrator creates a **new task** (`address_review`) rather than resuming the original agent's session.

**Context:** The original design's suspension/resume mechanism (§3) could theoretically handle review feedback: suspend the coder's task when a review is submitted, attach the review comments as resolved information, and resume. However, this conflates two distinct operations — "continue where you left off" (resume after an INFO_REQUEST) and "respond to external feedback on your completed work" (a new unit of work).

**Rationale:**

1. **The context has fundamentally changed.** The coder's original session ended with a PR submission. Review comments are new information that wasn't part of the original task scope. A fresh task with explicit inputs (PR + comments + original task summary) is cleaner than injecting new context into a stale session.

2. **Agent assignment flexibility.** The original coder agent may not be available. A new task can be assigned to any capable agent. Resume implies (but doesn't guarantee) the same agent, creating false expectations.

3. **Clean lifecycle tracking.** Each review round is a distinct, auditable event. The event log shows: task A completed → review → address_review task B created → B completed → re-review → etc. This is easier to reason about than task A completing, then being "uncompleted" and resumed.

4. **Bounded review loops.** Because each round is a new task, the orchestrator can enforce a max review rounds policy (e.g., 3 rounds before escalation) by counting `address_review` tasks for the same PR. With resume, this requires tracking resume-reason metadata.

5. **Suspension/resume stays simple.** Resume is reserved for its intended purpose: continuing interrupted work after a blocking condition is resolved (INFO_REQUEST, ESCALATION, orchestrator pause). Review feedback is not a "blocking condition" — it's new work.

**The `address_review` task type:**

| Field | Value |
|---|---|
| Task type | `address_review` |
| Input | PR number + review comments + original task description + original coder's summary |
| Output | Updated PR (pushed commits addressing comments) |
| Dependencies | The review that triggered it |

After the coder addresses comments, the PR re-enters the review cycle (agent review → human review). The orchestrator detects this is a re-review by the PR number linkage.

**What this means for suspension/resume:** Suspension/resume is used for:
- Agent calls `request_info` → suspend → orchestrator resolves → resume
- Agent calls `escalate` → suspend → orchestrator resolves → resume
- Orchestrator sends `TASK_PAUSE` (goal change, resource preemption) → suspend → resume with updated context
- Agent crashes → recover from checkpoint → resume

It is **not** used for:
- Review feedback on completed work (new `address_review` task instead)
- Re-doing failed work (new task, not resume of the failed one)
- Goal scope changes that invalidate a task (cancel + new task, not resume)

---

### 6.2 Decomposition Is Delegated to a Planner Agent

**Decision:** The orchestrator does not decompose goals. A specialized **Planner agent** performs decomposition. The orchestrator validates the result (DAG is acyclic, task types are known, dependencies reference valid IDs) but does not generate it.

**This resolves §7.1 for the POC** by selecting **Option A (Two-Phase Goals)** as the baseline. Every goal starts with a planner task. The planner's output is the task DAG. The orchestrator adopts it after validation.

**Rationale:**
- Keeps the orchestrator dumb — it's a state machine, not a reasoner
- Decomposition quality improves by tuning the planner's prompt, not by changing orchestrator code
- The planner's output is a regular task artifact — it gets summarized, stored, and is available as context for downstream agents

**Validation rules (orchestrator-enforced):**
- DAG must be acyclic
- All `dependsOn` references must point to valid task IDs within the same DAG
- All task types must be in the known set (`code`, `review`, `address_review`, etc.)
- At least one task must have no dependencies (a root node)
- No task may depend on itself

If validation fails, the orchestrator retries the planner with the validation errors as feedback (up to a configured max retries, then the goal fails).

---

## 7. Design Decisions â€” Addressing Core Assumptions

Four assumptions in this design are not safe to accept as constraints. Each needs a deliberate strategy. Below are options with tradeoffs.

---

### 7.1 Goals Are Decomposable Upfront

The current design assumes goals can be broken into a task DAG before work begins. This fails for exploratory, research-heavy, or ambiguous goals.

**Option A: Two-Phase Goals (Scout â†’ Plan â†’ Execute)**

Add an explicit scouting phase. Every goal starts with a lightweight "scout" task whose only job is to explore the problem space and propose a decomposition. The orchestrator doesn't build the DAG itself â€” a scouting agent does, and the orchestrator validates and adopts the result.

- *Pro:* Clean separation. The orchestrator stays dumb. Decomposition quality scales with agent capability.
- *Pro:* Scouting output becomes a pyramid-summarizable artifact, so the decomposition rationale is preserved in context.
- *Con:* Adds one round-trip before any real work starts. For simple, well-defined goals, this is pure overhead.
- *Con:* Scout may produce a bad plan. Need a validation gate or the ability for downstream agents to challenge the decomposition.

**Option B: Incremental DAGs (Plan Only the Next Horizon)**

Don't require a full DAG upfront. Instead, decompose only the *next 1-2 steps* plus a rough sketch of what comes after. After each step completes, re-decompose the next horizon using the new information.

- *Pro:* Naturally handles exploration. Each step informs the next decomposition.
- *Pro:* No wasted planning â€” you never build detailed plans for work that may become irrelevant.
- *Con:* The orchestrator can't estimate total effort, timeline, or resource needs upfront. Priority scoring becomes harder without knowing the full shape of a goal.
- *Con:* Higher orchestrator overhead â€” re-decomposition happens frequently, not once.
- *Con:* Risk of goal drift. Without a full plan, the goal can wander. Need a mechanism to periodically check "are we still heading toward the original intent?"

**Option C: Goal Type Classification (Structured vs. Exploratory)**

Classify goals at submission into types, each with a different decomposition strategy:

- **Structured goals** â†’ full DAG upfront (current model)
- **Exploratory goals** â†’ incremental DAGs (Option B)
- **Hybrid goals** â†’ scout phase (Option A), then structured execution

- *Pro:* No single approach is forced on all goals. Each type gets the strategy that fits.
- *Con:* Classification itself is a judgment call â€” who decides? Misclassification wastes effort.
- *Con:* Adds branching complexity to the orchestrator's scheduling logic.

---

### 7.2 Tasks Have Clear Boundaries and Completion Criteria

The current design assumes every task has a defined "done." This breaks for open-ended tasks like research, optimization, or creative work where output quality is continuous, not binary.

**Option A: Budget-Bounded Tasks**

Replace "completion criteria" with "effort budget." Every task gets a token/time/cost budget. The agent works until the budget is spent, then returns its best output. Quality is assessed after, not used as a stopping condition.

- *Pro:* Simple and enforceable. Every task terminates. No ambiguity about when to stop.
- *Pro:* Maps cleanly to real-world resource constraints.
- *Con:* Budget may be poorly calibrated â€” too low truncates good work, too high wastes resources on diminishing returns.
- *Con:* Shifts the hard question from "when is this done?" to "what budget should I set?" â€” which may be equally hard.

**Option B: Checkpoint-and-Review Loops**

Open-ended tasks emit periodic checkpoints. After each checkpoint, the orchestrator (or a reviewer agent) evaluates: "Is this sufficient for the goal, or should the agent continue?" The task loops until the reviewer says stop.

- *Pro:* Adapts to actual output quality. Good results terminate early; weak results get more time.
- *Pro:* Checkpoints are pyramid-summarizable, so progress is visible system-wide.
- *Con:* Reviewer adds cost and latency per loop iteration.
- *Con:* Risk of infinite loops if the reviewer's "sufficient" bar is poorly defined. Needs a hard max-iteration cap as a safety valve.

**Option C: Satisficing Criteria**

Define completion not as "perfect output" but as "output that meets a minimum bar." The task spec includes explicit satisficing criteria â€” e.g., "at least 5 sources identified," "covers all 3 competitor products," "confidence score > 0.7."

- *Pro:* Clear stopping conditions without requiring perfection.
- *Pro:* Testable â€” the orchestrator can mechanically check most satisficing criteria.
- *Con:* Hard to define good satisficing criteria for genuinely creative or ambiguous tasks.
- *Con:* Agents may optimize for the criteria rather than the actual goal (Goodhart's law).

---

### 7.3 Dependencies Are Explicit and Knowable

The current DAG model assumes you can declare all task dependencies upfront. In practice, hidden dependencies emerge mid-execution.

**Option A: Dependency Discovery via Info Requests**

Accept that the DAG will be incomplete. When an agent discovers it needs something unexpected, it sends an `INFO_REQUEST`. The orchestrator treats this as a **discovered dependency** â€” it either resolves it from existing context (pyramid lookup) or spawns a new task to produce the missing input, dynamically adding an edge to the DAG.

- *Pro:* Minimal upfront burden. Dependencies are discovered organically.
- *Pro:* Aligns naturally with the existing `INFO_REQUEST` mechanism â€” no new communication pattern needed.
- *Con:* Discovered dependencies suspend the requesting task until resolved. Frequent discoveries mean frequent suspension/resume cycles, adding overhead.
- *Con:* If discovery is frequent, the DAG mutates constantly, making progress tracking and priority calculation noisy.

**Option B: Speculative Dependency Analysis**

During decomposition (whether upfront or incremental), run a lightweight "dependency scan" that identifies *likely* dependencies based on the task descriptions and available context. Mark these as soft edges in the DAG â€” not enforced, but the scheduler prefers to respect them.

- *Pro:* Catches many hidden dependencies before they cause stalls.
- *Pro:* Soft edges don't block â€” they're scheduling hints, not hard constraints.
- *Con:* Speculative analysis can be wrong. False dependencies waste scheduling flexibility. Missed dependencies still require the fallback mechanism (Option A).
- *Con:* Adds a scan step to decomposition, which slows it down.

**Option C: Combine Both (Speculate + Discover)**

Use speculative analysis during decomposition (soft edges), but always support runtime discovery via `INFO_REQUEST` (hard edges added on-the-fly). The DAG starts as a best guess and converges toward reality as work proceeds.

- *Pro:* Best coverage â€” catches what it can upfront, handles the rest gracefully.
- *Con:* Most complex to implement and reason about. The DAG is now a living structure with two sources of mutation (re-decomposition and runtime discovery).

---

### 7.4 Goals Are Mostly Independent

The current design treats cross-goal context as an exception (shared context index). This breaks if goals are heavily interrelated â€” common in real environments where goals share resources, knowledge, or have conflicting requirements.

**Option A: Goal Groups**

Allow goals to be explicitly grouped. Goals in the same group share a unified context namespace â€” their pyramid summaries are cross-indexed by default, and changes to one goal's context trigger relevance checks across the group.

- *Pro:* Cheap way to handle known relationships. Groups are declared at submission time.
- *Pro:* The orchestrator can schedule group-member tasks with awareness of sibling goals.
- *Con:* Only handles *known* relationships. Emergent relationships between goals in different groups are still missed.
- *Con:* Large groups degrade toward "everything is related to everything," which defeats the purpose.

**Option B: Automatic Relationship Detection**

The orchestrator periodically scans Level 0-1 pyramid summaries across all goals and runs a clustering/similarity pass to detect emergent relationships. Detected relationships are surfaced as suggested cross-links.

- *Pro:* Catches relationships nobody anticipated.
- *Pro:* Leverages the pyramid model â€” scanning Level 0-1 across hundreds of goals is cheap.
- *Con:* Detection quality depends on the pyramid summaries being good. Bad Level 0 labels â†’ missed or false relationships.
- *Con:* What does the orchestrator *do* with detected relationships? Notify goal owners? Auto-group? This needs a clear action policy.

**Option C: Conflict Detection Layer**

Instead of trying to link all related goals, focus specifically on **conflicts** â€” goals that contradict, compete for the same resources, or would produce incompatible outcomes. A dedicated conflict-detection pass runs whenever a new goal is submitted or an existing goal's scope changes.

- *Pro:* Focused on the highest-value problem. Two unrelated but non-conflicting goals don't need linking.
- *Pro:* Conflict detection can be rule-based (resource overlap, entity overlap) + heuristic (semantic similarity on objectives), keeping it lightweight.
- *Con:* Misses collaborative relationships â€” goals that could *help* each other by sharing discoveries.
- *Con:* Conflict resolution itself is hard. Detection without resolution just creates alerts.

**Option D: Combine Goal Groups + Automatic Detection + Conflict Layer**

Explicit groups for known relationships. Automatic detection for emergent ones. Conflict layer as a safety net. Each addresses a different failure mode.

- *Pro:* Most complete coverage.
- *Con:* Most operational complexity. Three systems to maintain, tune, and debug.

---

## 8. External Change Handling

Goals and constraints change mid-flight. A deadline moves, requirements shift, a stakeholder cancels a workstream. The orchestrator must handle this gracefully without losing completed work or letting agents operate on stale assumptions.

### 8.1 Change Ingestion â€” Structured GOAL_UPDATE

A `GOAL_UPDATE` is not a free-text message. The operator must declare the change type:

| Change Type | Meaning | Example |
|---|---|---|
| `SCOPE_CHANGE` | The goal now asks for something fundamentally different | "We're targeting enterprise, not SMB" |
| `CONSTRAINT_CHANGE` | Requirements, deadlines, budgets, or rules changed | "Budget cut by 30%", "Must also support mobile" |
| `PRIORITY_CHANGE` | Relative importance shifted | "This is now critical, bump to top" |
| `CANCELLATION` | Goal is abandoned entirely | "Kill this project" |

The update payload contains: the change type, a natural-language description of what changed (for impact analysis), and the updated goal spec (for re-decomposition if needed). The orchestrator diffs the old and new specs to identify what specifically moved â€” the operator describes the *intent*, the orchestrator determines the *structural impact*.

### 8.2 Blast Radius Assessment

The orchestrator's response depends on the change type:

**Scope changes â†’ conservative (full re-decomposition).**
The goal is asking for something meaningfully different. Don't try to salvage the existing DAG â€” re-decompose from scratch using the updated spec, then diff against the old DAG. Tasks that exist in both and are unaffected get preserved. Everything else is invalidated. This is expensive but safe. Scope changes are rare enough that the cost is acceptable.

**Constraint and priority changes â†’ targeted impact analysis.**
The orchestrator (or a dedicated analysis agent) takes the change description, the current DAG, and the Level 1-2 pyramid summaries of all in-flight and pending tasks. It produces an impact assessment:

- **Unaffected tasks** â€” continue without interruption
- **Invalidated tasks** â€” must be stopped and re-planned
- **Ambiguous tasks** â€” may or may not be affected; orchestrator pauses these and flags for human review if confidence is low

The analysis uses pyramid summaries rather than full artifacts to stay fast. If the analysis agent can't confidently classify a task, it defaults to "ambiguous" (safe side).

**Priority changes** are the lightest â€” no task invalidation, just re-score and re-sort the scheduling queue. In-flight tasks continue.

**Cancellations â†’ immediate teardown.**
All in-flight tasks receive `TASK_CANCEL`. All pending tasks are removed from the queue. Completed work and its pyramids are preserved in the context store (other goals may reference it). The goal moves to `ABANDONED` status.

### 8.3 In-Flight Task Handling

When the blast radius assessment identifies tasks that must stop, the orchestrator applies a graduated response:

**Default: Graceful pause (`TASK_PAUSE`).**
The wrapper enforces a graceful stop: the agent's next tool use is denied, and the agent gets one final turn to produce a partial summary. The partial work is checkpointed, pyramided, and stored. The task moves to `SUSPENDED` (or `CANCELLED` depending on the change type). This is the standard path â€” it preserves the most useful partial output with minimal waste.

**Optimization: Let it finish if close.**
If the task's observable metrics (resource consumption vs. budget, tool call count vs. historical baseline for this task type) suggest it is near completion, the orchestrator lets it finish. The completed output may still be useful under the new constraints, and the marginal cost of finishing is lower than the cost of re-doing the work later. If the output turns out to be irrelevant, it still gets pyramided â€” no harm done beyond the compute. The near-completion threshold should be configurable per goal or change type.

**Cancellations only: Hard interrupt (`TASK_CANCEL`).**
Reserved for goal cancellation. Agent process is terminated immediately. Partial work is recovered from the last durable checkpoint. No clean summary.

### 8.4 Post-Change Recovery

After in-flight tasks are handled, the orchestrator runs a recovery sequence:

1. **Re-decompose** the affected goal (full re-decomposition for scope changes, partial for constraint changes â€” only the invalidated portion of the DAG is re-planned)
2. **Diff** the new DAG against the old one. Identify:
   - Tasks carried over unchanged â†’ status preserved
   - Tasks carried over with modifications â†’ re-dispatch with updated specs
   - New tasks â†’ add to scheduling queue
   - Removed tasks â†’ mark `CANCELLED`, preserve any completed work
3. **Rebuild context** â€” tag the goal's context store with a "mutation event" marker. This triggers:
   - Goal-level pyramid regeneration (the old synthesis is stale)
   - A freshness re-score on all task-level pyramids (completed work that's no longer relevant gets demoted in future context assembly, but not deleted)
4. **Re-evaluate priority** across all goals â€” the change may have cascading effects on other goals, especially if cross-goal dependencies exist
5. **Resume scheduling** â€” the orchestrator returns to the steady-state loop with the updated DAG and refreshed context

### 8.5 Change Audit Trail

Every `GOAL_UPDATE` and its downstream effects are logged as a single atomic event in the durable log:

- The original change request (type, description, updated spec)
- The impact assessment result (which tasks affected, which preserved)
- The actions taken (pauses, cancels, re-decompositions)
- The resulting new DAG

This enables replay ("what happened when the deadline moved?") and accountability ("who changed the scope and what broke?"). The change event itself is pyramid-summarized and becomes part of the goal's context â€” future agents working on this goal can see that the goal mutated and why.

---

## Open Questions to Resolve Per Implementation

- **Quality gate depth** â€” how much validation should the orchestrator do on task outputs? Lightweight format checks are cheap. Semantic correctness checks require their own agent call, which adds latency and cost.
- **Decomposition authority** â€” should the orchestrator decompose goals itself, or delegate decomposition to a specialized "planner" agent? Delegation is more flexible but adds a round-trip.
- **Context budget allocation** â€” when multiple goals compete for agent time and context space, how is the budget split? This is essentially a resource allocation problem with no universal answer.
- **Human-in-the-loop boundaries** â€” which escalations require human input vs. automated resolution? Too much automation risks silent failures; too little creates bottlenecks.
- **Pyramid zoom level count** â€” how many levels per pyramid? More levels = finer-grained zoom control but higher generation cost. Diminishing returns past 5-6 levels for most content. The right number likely varies by artifact type (a 200-word decision memo needs fewer levels than a 5,000-word research report).
- **Pyramid generation cost** â€” generating all zoom levels on every task completion adds latency to the critical path. Can this be done asynchronously (background job after result is stored) without causing stale-context issues for immediately subsequent tasks?
- **Zoom level fidelity** â€” how do you validate that a Level 1 summary actually preserves the essential meaning of the full artifact? Lossy compression at low zoom levels could cause agents to make wrong relevance judgments during the survey phase. Consider spot-checking pyramids with a validation agent.
- **Drill-down cost** â€” because `INFO_REQUEST` triggers suspension, a zoom drill-down is expensive compared to a simple lookup. Should there be a lightweight "inline zoom" path for pre-computed pyramid lookups that avoids full suspension? This trades protocol simplicity for efficiency.
- **Impact analysis confidence threshold** â€” during targeted blast radius assessment, how confident must the analysis be before classifying a task as "unaffected" vs. "ambiguous"? A low threshold keeps more work running but risks stale-assumption waste. A high threshold pauses more tasks unnecessarily.
- **Near-completion threshold** â€” the "let it finish if close" rule is a heuristic. The right threshold depends on task cost and change severity. Should this be configurable per goal or per change type?
- **Cascading change propagation** â€” if a goal change affects cross-goal dependencies (via the shared context index or goal groups), how far does the blast radius assessment propagate? One hop? Transitive? Unbounded propagation risks a chain reaction across the entire system.
- **Suspension summary quality** â€” when an agent is told to summarize and stop, summary quality varies. Is it worth a validation pass on suspension summaries, or are raw checkpoints sufficient for resume?
- **Session resume reliability** â€” if the agent runtime supports session resumption, how long are sessions valid? If there's a TTL, conversation history replay becomes the primary resume path, not a fallback. This needs empirical testing.
