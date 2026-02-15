#!/usr/bin/env node

import { Command } from "commander";
import { getConfig } from "../config/index.js";

const program = new Command();

program
  .name("orchestrator")
  .description("Agent orchestrator for decomposing and executing coding goals")
  .version("0.1.0");

// Init command
program
  .command("init")
  .description("Initialize the orchestrator database")
  .action(async () => {
    const config = getConfig();
    console.log("Initializing orchestrator...");
    console.log("Database path:", config.dbPath);
    // TODO: Initialize database schema
    console.log("✓ Database initialized");
  });

// Goal commands
const goalCmd = program.command("goal").description("Manage coding goals");

goalCmd
  .command("submit")
  .description("Submit a new coding goal")
  .argument("<description>", "Goal description")
  .requiredOption("--repo <path>", "Repository path")
  .option("--priority <number>", "Priority (higher = more urgent)", "0")
  .action(async (description: string, options: { repo: string; priority: string }) => {
    console.log("Submitting goal:", description);
    console.log("Repository:", options.repo);
    console.log("Priority:", options.priority);
    // TODO: Submit goal to orchestrator
  });

goalCmd
  .command("status")
  .description("Show goal status")
  .argument("<goal-id>", "Goal ID")
  .action(async (goalId: string) => {
    console.log("Goal status for:", goalId);
    // TODO: Query goal status
  });

goalCmd
  .command("list")
  .description("List all goals")
  .option("--status <status>", "Filter by status")
  .action(async (options: { status?: string }) => {
    console.log("Listing goals...");
    if (options.status) {
      console.log("Filter:", options.status);
    }
    // TODO: List goals
  });

// Task commands
const taskCmd = program.command("task").description("Manage tasks");

taskCmd
  .command("list")
  .description("List tasks for a goal")
  .argument("<goal-id>", "Goal ID")
  .action(async (goalId: string) => {
    console.log("Listing tasks for goal:", goalId);
    // TODO: List tasks
  });

// Control commands
program
  .command("pause")
  .description("Pause a running task")
  .argument("<task-id>", "Task ID")
  .action(async (taskId: string) => {
    console.log("Pausing task:", taskId);
    // TODO: Send pause signal
  });

program
  .command("cancel")
  .description("Cancel a goal and all its tasks")
  .argument("<goal-id>", "Goal ID")
  .action(async (goalId: string) => {
    console.log("Cancelling goal:", goalId);
    // TODO: Cancel goal
  });

program.parse();
