import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Task governance & review handoff check (P00-02):
 * - Every task in tasks/PHASE_*.md must use an allowed status enum.
 * - Every task marked DONE must have its LATEST session section in PROGRESS.md
 *   recording an Independent Tech Lead Reviewer `VERDICT: APPROVED` (and not CHANGES_REQUESTED/NEEDS_REVIEW).
 *
 * Optional CLI overrides for negative testing (non-mutating):
 *   --tasks-dir <path> --progress <path>
 */
const root = resolve(import.meta.dirname, '..');

function getArgValue(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return resolve(process.argv[idx + 1]);
  }
  return fallback;
}

const tasksDir = getArgValue('--tasks-dir', resolve(root, 'tasks'));
const progressPath = getArgValue('--progress', resolve(root, 'PROGRESS.md'));
const progressText = readFileSync(progressPath, 'utf8');

/**
 * Parse `## Session ...` blocks and map each task ID to its ordered list of session blocks.
 */
function parseTaskSessions(markdown) {
  const byTask = new Map();
  const sections = markdown.split(/\r?\n(?=##\s+Session\b)/);
  for (const section of sections) {
    const headerLine = section.split(/\r?\n/, 1)[0] ?? '';
    if (!headerLine.startsWith('## Session')) {
      continue;
    }
    const taskMatch = /\b(P\d{2}-\d{2})\b/.exec(headerLine);
    if (!taskMatch) {
      continue;
    }
    const taskId = taskMatch[1];
    const list = byTask.get(taskId) ?? [];
    list.push(section);
    byTask.set(taskId, list);
  }
  return byTask;
}

const taskSessions = parseTaskSessions(progressText);
const ALLOWED_STATUSES = new Set(['NOT_STARTED', 'IN_PROGRESS', 'NEEDS_REVIEW', 'BLOCKED', 'DONE']);
const phaseFiles = readdirSync(tasksDir)
  .filter((name) => /^PHASE_\d{2}\.md$/.test(name))
  .sort();

let taskCount = 0;
let doneCount = 0;
const errors = [];

for (const file of phaseFiles) {
  const content = readFileSync(resolve(tasksDir, file), 'utf8');
  const lines = content.split(/\r?\n/);
  let currentTask = null;

  for (let i = 0; i < lines.length; i += 1) {
    const headingMatch = /^##\s+(P\d{2}-\d{2})\b/.exec(lines[i]);
    if (headingMatch) {
      currentTask = headingMatch[1];
      taskCount += 1;
      continue;
    }
    const statusMatch = /^-\s+Status:\s+([A-Z_]+)\s*$/.exec(lines[i]);
    if (statusMatch && currentTask) {
      const status = statusMatch[1];
      if (!ALLOWED_STATUSES.has(status)) {
        errors.push(`${file}:${i + 1} invalid status '${status}' for ${currentTask}`);
      }
      if (status === 'DONE') {
        doneCount += 1;
        const sessions = taskSessions.get(currentTask) ?? [];
        const latestSession = sessions.at(-1) ?? '';
        const headerLine = latestSession.split(/\r?\n/, 1)[0] ?? '';
        const hasIndependentApproval =
          /Independent Tech Lead Reviewer[\s\S]*?VERDICT:\s*APPROVED/i.test(latestSession) &&
          !/\((NEEDS_REVIEW|CHANGES_REQUESTED|BLOCKED)\)\s*$/.test(headerLine);
        if (!hasIndependentApproval) {
          errors.push(
            `${file}:${i + 1} task ${currentTask} is DONE without a latest-session Independent Tech Lead VERDICT: APPROVED record in PROGRESS.md`,
          );
        }
      }
      currentTask = null;
    }
  }
}

if (errors.length > 0) {
  for (const err of errors) {
    console.error(`FAIL: ${err}`);
  }
  process.exit(1);
}

console.log(
  `PASS: Task governance check verified ${taskCount} tasks (${doneCount} DONE with per-task independent review evidence).`,
);
