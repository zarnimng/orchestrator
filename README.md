# Agent Orchestrator - POC

A proof-of-concept system for orchestrating Claude agents to decompose and execute coding goals through PR-based workflows.

## Quick Start

### Prerequisites

- Node.js ≥20
- Docker & Docker Compose
- Anthropic API key

### Setup

1. **Install dependencies**
   ```bash
   npm install
   ```

2. **Start Gitea**
   ```bash
   docker compose up -d
   ```

   Wait for Gitea to be healthy, then visit http://localhost:3000
   - Complete initial setup (create admin user)
   - Generate API token: Settings → Applications → Generate New Token
   - Create a test repository

3. **Configure environment**
   ```bash
   cp .env.example .env
   # Edit .env with your ANTHROPIC_API_KEY and GITEA_API_TOKEN
   ```

4. **Initialize database**
   ```bash
   npm run build
   npm start -- init
   ```

### Usage

```bash
# Submit a coding goal
npm start -- goal submit "Add input validation to /users endpoint" --repo /path/to/repo

# Check goal status
npm start -- goal status <goal-id>

# List all goals
npm start -- goal list

# List tasks for a goal
npm start -- task list <goal-id>

# Pause a running task
npm start -- pause <task-id>

# Cancel a goal
npm start -- cancel <goal-id>
```

## Development

```bash
# Type check
npm run typecheck

# Watch mode
npm run dev

# Run tests
npm test

# Lint
npm run lint
```

## Architecture Overview

```
User → CLI → Orchestrator → Agent Pool → Gitea
                ↓
          Event Log (SQLite)
```

**Flow:**
1. User submits coding goal
2. Planner agent decomposes to task DAG
3. Coder agents implement tasks on branches
4. Reviewer agents review PRs
5. Human approves in Gitea UI
6. Orchestrator merges and schedules next tasks

## Current Status: Phase 0

Validating:
- TypeScript project structure ✓
- Gitea Docker setup
- Gitea API integration
- Agent SDK hook injection
- MCP custom tool registration

See `docs/poc-design.md` for full design and phased build plan.

## Project Structure

```
├── src/
│   ├── types/       # Core types (Goal, Task, Event, Result)
│   ├── db/          # SQLite event log + snapshots
│   ├── core/        # Orchestrator, scheduler, state machine
│   ├── agents/      # Wrapper, roles, checkpointing
│   ├── gitea/       # API client + MCP tools
│   ├── cli/         # Commander.js interface
│   └── config/      # Environment config
├── docs/            # Design documentation
└── docker-compose.yml
```

## License

MIT
