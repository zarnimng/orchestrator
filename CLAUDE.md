# Agent Orchestrator

## What This Is

A TypeScript-based orchestration system that decomposes coding goals into task DAGs and executes them using Claude agents with PR-based review workflows.

**Flow:** User submits goal → Planner decomposes to DAG → Coder implements on branch → Reviewer reviews PR → Human approves → Merge → Repeat

## Architecture

- **Orchestrator:** Event-sourced state machine (SQLite event log + snapshots)
- **Agent Wrapper:** Child processes with checkpoint tiers, pause/cancel/resume
- **Agent Roles:** Planner (DAG generation), Coder (implementation + PR), Reviewer (PR review)
- **Git Server:** Gitea (Docker, GitHub-compatible API)
- **Persistence:** SQLite (better-sqlite3) - append-only events + materialized state

## Key Concepts

### State Machines
- **Goal:** submitted → decomposed → in_progress → completed/failed/abandoned
- **Task:** pending → assigned → in_progress → suspended → completed/failed/cancelled

### Event Sourcing
All state transitions append to event log. Recovery = snapshot + replay.

### Task Types
- `plan`: Planner produces DAG
- `code`: Coder implements feature on branch + creates PR
- `review`: Reviewer analyzes PR, approves or requests changes
- `address_review`: Coder addresses review comments (new task, not resume)

### Coordination Tools (MCP)
Agents get injected tools: `request_info`, `escalate`, `report_progress`

### Checkpointing
- In-memory ring buffer (frequent, lightweight)
- Durable SQLite (trigger conditions: failures, pauses, every N tool calls)
- Resume: session ID (if available) or history replay fallback

## Project Structure

```
src/
├── types/          # Core discriminated unions (Goal, Task, Events, Results)
├── db/             # Event log, snapshots, queries
├── core/           # Orchestrator, scheduler, state machine
├── agents/         # Wrapper, roles (planner/coder/reviewer), hooks
├── gitea/          # API client, MCP tools
├── cli/            # Commander.js interface
└── config/         # Dotenv + typed config
```

## Current Phase: Phase 0

**Goal:** Validate stack + Gitea integration + Agent SDK capabilities

- [x] TypeScript project init
- [ ] Define core types from data model
- [ ] Gitea Docker setup
- [ ] Gitea API client (branch, PR, review, merge)
- [ ] SDK verification: hook injection + custom MCP tools

**Exit Criteria:** Gitea PR lifecycle works. SDK hooks and MCP tools verified in TypeScript.

## Critical Design Decisions

1. **New task for review fixes:** Addressing review comments creates a fresh `address_review` task, not resume
2. **One branch per task:** Each coding task gets its own branch off main
3. **Event sourcing mandatory:** Every transition goes through append-only log
4. **Agent generates DAG:** Planner agent produces the task decomposition, orchestrator validates
5. **Human review via polling:** Simple polling loop for POC, webhooks in MVP

## Tech Stack

| Component | Technology | Why |
|-----------|------------|-----|
| Language | TypeScript (strict) | Discriminated unions, compile-time safety |
| Agent SDK | @anthropic-ai/sdk | Hook injection, MCP tools, streaming |
| Persistence | better-sqlite3 | Append-only log, sync API, zero infra |
| Git Server | Gitea (Docker) | GitHub-compatible API, PR review UX |
| IPC | child_process.fork | Node IPC for wrapper ↔ orchestrator |
| CLI | Commander.js | Goal submission, status inspection |

## Key Files (Once Built)

- `src/types/core.ts`: All discriminated unions (Goal, Task, Event, Result)
- `src/db/event-log.ts`: Append-only event persistence
- `src/core/orchestrator.ts`: Main event loop
- `src/agents/wrapper.ts`: Agent process manager with checkpointing
- `src/gitea/client.ts`: Gitea API wrapper
- `.env`: Config (Gitea URL, API token, repo paths, pool size)

## Development Workflow

```bash
# Install
npm install

# Type check
npm run typecheck

# Dev (watch mode)
npm run dev

# Build
npm run build

# Run (after build)
npm start -- goal submit "Add validation to /users endpoint"
```

## Testing Strategy

Each phase has defined scenarios + edge cases. See `docs/poc-design.md` for full test matrices.

## Reference

Full design: `docs/poc-design.md`
