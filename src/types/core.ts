/**
 * Core type definitions for the Agent Orchestrator
 * All types use discriminated unions for type-safe state machines
 */

// ============================================================================
// Goal & Task Lifecycle
// ============================================================================

export type GoalStatus =
  | "submitted"
  | "decomposed"
  | "in_progress"
  | "completed"
  | "failed"
  | "abandoned";

export type TaskStatus =
  | "pending"
  | "assigned"
  | "in_progress"
  | "suspended"
  | "completed"
  | "failed"
  | "cancelled";

export interface Goal {
  id: string;
  description: string;
  repoPath: string; // local path to the target repo
  priority: number;
  status: GoalStatus;
  taskDag: TaskDAG | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Task {
  id: string;
  goalId: string;
  type: TaskType;
  description: string;
  status: TaskStatus;
  dependsOn: string[]; // task IDs
  assignedAgent: string | null;
  result: TaskResult | null;
  prNumber: number | null; // Gitea PR number, if applicable
  branchName: string | null;
  reviewRound: number; // 0 for initial code, increments per address_review
  createdAt: Date;
  updatedAt: Date;
}

export type TaskType = "plan" | "code" | "review" | "address_review";

export interface TaskDAG {
  tasks: Map<string, Task>;
  edges: Array<{ from: string; to: string }>;
}

// ============================================================================
// Task Results (discriminated union)
// ============================================================================

export type TaskResult =
  | TaskCompletedResult
  | TaskSuspendedResult
  | TaskFailedResult;

export interface TaskCompletedResult {
  type: "completed";
  output: string;
  summary: string;
  checkpoint: DurableCheckpoint;
}

export interface TaskSuspendedResult {
  type: "suspended";
  pendingRequest: PendingRequest | null;
  partialSummary: string;
  checkpoint: DurableCheckpoint;
  sessionId: string | null;
}

export interface TaskFailedResult {
  type: "failed";
  reason: string;
  checkpoint: DurableCheckpoint | null;
  error?: string;
}

// ============================================================================
// Pending Requests & Escalations
// ============================================================================

export type PendingRequestType = "INFO_REQUEST" | "ESCALATION";

export interface PendingRequest {
  type: PendingRequestType;
  question: string;
  context?: string;
}

// ============================================================================
// Orchestrator Events (discriminated union)
// ============================================================================

export type OrchestratorEvent =
  | GoalSubmittedEvent
  | GoalDecomposedEvent
  | TaskAssignedEvent
  | TaskCompletedEvent
  | TaskSuspendedEvent
  | TaskFailedEvent
  | TaskCancelledEvent
  | InfoRequestEvent
  | InfoResolvedEvent
  | PRCreatedEvent
  | PRReviewedEvent
  | PRMergedEvent
  | HumanReviewRequestedEvent
  | HumanReviewCompletedEvent;

export interface GoalSubmittedEvent {
  type: "goal_submitted";
  goal: Goal;
}

export interface GoalDecomposedEvent {
  type: "goal_decomposed";
  goalId: string;
  dag: TaskDAG;
}

export interface TaskAssignedEvent {
  type: "task_assigned";
  taskId: string;
  agentId: string;
}

export interface TaskCompletedEvent {
  type: "task_completed";
  taskId: string;
  result: TaskResult;
}

export interface TaskSuspendedEvent {
  type: "task_suspended";
  taskId: string;
  result: TaskResult;
}

export interface TaskFailedEvent {
  type: "task_failed";
  taskId: string;
  result: TaskResult;
}

export interface TaskCancelledEvent {
  type: "task_cancelled";
  taskId: string;
  reason: string;
}

export interface InfoRequestEvent {
  type: "info_request";
  taskId: string;
  request: PendingRequest;
}

export interface InfoResolvedEvent {
  type: "info_resolved";
  taskId: string;
  resolution: string;
}

export interface PRCreatedEvent {
  type: "pr_created";
  taskId: string;
  prNumber: number;
  url: string;
}

export interface PRReviewedEvent {
  type: "pr_reviewed";
  taskId: string;
  prNumber: number;
  approved: boolean;
  comments: ReviewComment[];
}

export interface PRMergedEvent {
  type: "pr_merged";
  taskId: string;
  prNumber: number;
}

export interface HumanReviewRequestedEvent {
  type: "human_review_requested";
  taskId: string;
  prNumber: number;
}

export interface HumanReviewCompletedEvent {
  type: "human_review_completed";
  taskId: string;
  approved: boolean;
  comments: ReviewComment[];
}

// ============================================================================
// Agent Pool
// ============================================================================

export type AgentRole = "planner" | "coder" | "reviewer";
export type AgentStatus = "idle" | "working" | "stalled" | "unreachable";

export interface AgentSlot {
  id: string;
  role: AgentRole;
  status: AgentStatus;
  currentTaskId: string | null;
  pid: number | null; // OS process ID of the wrapper
}

// ============================================================================
// Checkpoints
// ============================================================================

export interface DurableCheckpoint {
  id: number;
  taskId: string;
  checkpointSeq: number;
  timestamp: Date;
  agentId: string;
  sessionId: string | null;
  elapsedSeconds: number;
  toolCalls: number;
  tokensUsed: number | null;
  summary: string | null;
  messageHistory: unknown; // Serialized conversation for replay
  metadata: CheckpointMetadata | null;
}

export interface CheckpointMetadata {
  toolHistogram?: Record<string, number>;
  lastToolName?: string;
  errorCount?: number;
  [key: string]: unknown;
}

// ============================================================================
// Gitea/GitHub Types
// ============================================================================

export interface ReviewComment {
  id: number;
  path: string;
  line: number;
  body: string;
  author: string;
  createdAt: Date;
}

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed" | "merged";
  baseBranch: string;
  headBranch: string;
  author: string;
  createdAt: Date;
  updatedAt: Date;
  mergedAt: Date | null;
}

// ============================================================================
// Serialization Helpers
// ============================================================================

/**
 * Serializable version of TaskDAG (Map → Array for JSON)
 */
export interface SerializableTaskDAG {
  tasks: Array<[string, Task]>;
  edges: Array<{ from: string; to: string }>;
}

export function serializeTaskDAG(dag: TaskDAG): SerializableTaskDAG {
  return {
    tasks: Array.from(dag.tasks.entries()),
    edges: dag.edges,
  };
}

export function deserializeTaskDAG(serialized: SerializableTaskDAG): TaskDAG {
  return {
    tasks: new Map(serialized.tasks),
    edges: serialized.edges,
  };
}
