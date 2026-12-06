import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acquireOrRenewLease,
  beginSideEffectCommand,
  computeDeliveryActionDigest,
  confirmTaskStopped,
  createDeterministicFixtureProvider,
  createDurableTask,
  createScopedWorktree,
  decideHumanApproval,
  deliverReviewedTask,
  generateDeviceKeyPair,
  inspectAndValidateWorktreeDiff,
  loadAndVerifyCheckpoint,
  markCommandUncertain,
  RunnerProblemError,
  reconcileSideEffectCommand,
  recordQaEvidence,
  registerDevice,
  removeScopedWorktree,
  requestHumanApproval,
  requestTaskCancellation,
  runAgentToolLoop,
  runHardenedGit,
  sha256Hex,
  submitIndependentReview,
  submitTaskRevision,
  transitionTaskToImplementing,
  writeArtifactAtomically,
  writeVerifiedCheckpoint,
} from '../../apps/runner/dist/index.js';
import {
  applyLocalMigrations,
  approvals,
  createEngDb,
  createPgPool,
  eq,
  tasks,
  withActorTransaction,
} from '../../packages/database/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const ISSUER = 'https://local.agentic.test/auth/v1';

function initSyntheticRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true });
  const initRes = runHardenedGit(repoDir, ['init', '-b', 'main']);
  if (initRes.status !== 0) {
    throw new Error(`git init failed: ${initRes.stderr}`);
  }
  runHardenedGit(repoDir, ['config', 'user.email', 'p02-03@example.test']);
  runHardenedGit(repoDir, ['config', 'user.name', 'P02-03 Fixture']);

  writeFileSync(
    join(repoDir, 'math.mjs'),
    'export function multiply(a, b) {\n  return a + b; // bug\n}\n',
    'utf8',
  );
  writeFileSync(
    join(repoDir, 'math.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { multiply } from './math.mjs';",
      "test('multiply returns product', () => {",
      '  assert.equal(multiply(6, 7), 42);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  runHardenedGit(repoDir, ['add', '.']);
  const commitRes = runHardenedGit(repoDir, ['commit', '-m', 'initial buggy multiply']);
  if (commitRes.status !== 0) {
    throw new Error(`git commit failed: ${commitRes.stderr}`);
  }
  const headRes = runHardenedGit(repoDir, ['rev-parse', 'HEAD']);
  return headRes.stdout.trim();
}

describe('P02-03, SEC-03/12 & REC-02/03/07: Checkpoint, reconciliation and reviewed delivery', () => {
  let container: StartedTestContainer;
  let adminPool: ReturnType<typeof createPgPool>;
  let runtimePool: ReturnType<typeof createPgPool>;
  let engDb: ReturnType<typeof createEngDb>;
  let tempRoot: string;

  const ownerId = randomUUID();
  const reviewerId = randomUUID();
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  let deviceId = '';
  let leaseEpoch = 0;

  const ownerActor = { principalId: ownerId, issuer: ISSUER };
  const reviewerActor = { principalId: reviewerId, issuer: ISSUER };

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agentic-p02-03-'));

    container = await startEphemeralContainer({
      image: POSTGRES_IMAGE,
      exposedPorts: [5432],
      env: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'p02_03_ephemeral_admin_pw',
        POSTGRES_DB: 'agentic_p02_03',
      },
    });

    const host = container.getHost();
    const port = container.getMappedPort(5432);

    adminPool = createPgPool({
      connectionString: `postgresql://postgres:p02_03_ephemeral_admin_pw@${host}:${port}/agentic_p02_03`,
    });
    await applyLocalMigrations(adminPool);

    await adminPool.query(
      "alter role agentic_runtime login password 'p02_03_runtime_pw' nobypassrls",
    );

    runtimePool = createPgPool({
      connectionString: `postgresql://agentic_runtime:p02_03_runtime_pw@${host}:${port}/agentic_p02_03`,
    });
    engDb = createEngDb(runtimePool);

    // Seed owner, distinct Tech Lead reviewer, workspace, project, and project membership
    await adminPool.query(
      `insert into eng.principals (id, issuer, subject, actor_kind) values
        ($1, $3, 'owner:p02-03', 'human'),
        ($2, $3, 'tech-lead:p02-03', 'human')`,
      [ownerId, reviewerId, ISSUER],
    );
    await adminPool.query(
      `insert into eng.workspaces (id, owner_id, kind, name) values ($1, $2, 'personal', 'P02-03 Workspace')`,
      [workspaceId, ownerId],
    );
    await adminPool.query(
      `insert into eng.projects (id, workspace_id, name, repo_ref) values ($1, $2, 'P02-03 Project', 'local://repo')`,
      [projectId, workspaceId],
    );
    await adminPool.query(
      `insert into eng.project_members (id, project_id, principal_id, permission) values
        ($1, $2, $3, 'admin'),
        ($4, $2, $5, 'write')`,
      [randomUUID(), projectId, ownerId, randomUUID(), reviewerId],
    );

    const keyPair = generateDeviceKeyPair();
    const device = await registerDevice(engDb, ownerActor, keyPair.publicKeyPem);
    deviceId = device.id;
    const lease = await acquireOrRenewLease(engDb, ownerActor, projectId, deviceId, 600);
    leaseEpoch = lease.epoch;
  }, 120_000);

  afterAll(async () => {
    await runtimePool?.end();
    await adminPool?.end();
    await container?.stop();
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('completes a real reviewed small task end-to-end with worktree diff, QA evidence, independent review and human approval', async () => {
    const repoDir = join(tempRoot, 'repo-e2e');
    const wtPath = join(tempRoot, 'worktree-e2e');
    const artifactDir = join(tempRoot, 'artifacts-e2e');
    const baseCommitSha = initSyntheticRepo(repoDir);
    const worktree = createScopedWorktree(repoDir, wtPath);

    try {
      const task = await createDurableTask(engDb, ownerActor, projectId, {
        requirement: 'Fix multiply() in math.mjs so multiply(6, 7) returns 42',
        controlMode: 'copilot',
      });
      await transitionTaskToImplementing(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        leaseEpoch,
        expectedStateVersion: task.stateVersion,
      });

      const adapter = createDeterministicFixtureProvider(
        [
          {
            rawToolCall: {
              tool: 'file_write',
              path: 'math.mjs',
              content: 'export function multiply(a, b) {\n  return a * b;\n}\n',
            },
          },
          { rawToolCall: { tool: 'run_test', testFile: 'math.test.mjs' } },
          {
            rawToolCall: {
              tool: 'finish',
              summary: 'Fixed multiply() and verified math.test.mjs passes.',
            },
          },
        ],
        { authorizedProviders: ['deterministic-fixture'], localOnly: true },
      );

      const loopResult = await runAgentToolLoop({
        adapter,
        worktreePath: worktree.worktreePath,
        requirement: task.requirement,
        controlMode: 'copilot',
      });
      expect(loopResult.stopReason).toBe('completed');
      expect(loopResult.evidenceKind).toBe('deterministic-fixture');
      expect(loopResult.testPassed).toBe(true);

      const diffCheck = inspectAndValidateWorktreeDiff(worktree.worktreePath);
      expect(diffCheck.changedFiles).toContain('math.mjs');
      const sourceDigest = diffCheck.sourceDigest;

      // Persist verified checkpoint on disk + DB
      const cpPath = join(artifactDir, `cp-${task.id}.json`);
      const cp = await writeVerifiedCheckpoint(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        leaseEpoch,
        revision: 0,
        artifactPath: cpPath,
        checkpointState: {
          step: 'post_tool_loop',
          sourceDigest,
          changedFiles: diffCheck.changedFiles,
        },
      });
      const reloadedCp = await loadAndVerifyCheckpoint(engDb, ownerActor, cp.id);
      expect(reloadedCp.artifactDigest).toBe(cp.artifactDigest);

      // Submit immutable revision 1 authored by ownerId
      const rev1 = await submitTaskRevision(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        leaseEpoch,
        baseCommitSha,
        sourceDigest,
        authorPrincipalIds: [ownerId],
      });
      expect(rev1.revision).toBe(1);
      expect(rev1.state).toBe('verifying');

      // Record real QA evidence artifact from math.test.mjs run
      const qaPath = join(artifactDir, `qa-${task.id}-r1.json`);
      const qaBytes = Buffer.from(
        JSON.stringify({
          taskId: task.id,
          revision: 1,
          toolAudit: loopResult.toolAudit,
          passed: true,
        }),
        'utf8',
      );
      const qaDigest = writeArtifactAtomically(qaPath, qaBytes);
      const qaRecord = await recordQaEvidence(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        revision: 1,
        kind: 'unit_test',
        artifactPath: qaPath,
        expectedDigest: qaDigest,
        passed: true,
      });
      expect(qaRecord.taskState).toBe('in_review');

      // Independent Tech Lead Review under distinct reviewerActor
      const reviewRecord = await submitIndependentReview(engDb, reviewerActor, {
        projectId,
        taskId: task.id,
        revision: 1,
        sourceDigest,
        evidenceDigest: qaDigest,
        outcome: 'approved',
        findings: { verdict: 'APPROVED', notes: 'Verified diff and real node --test output.' },
      });
      expect(reviewRecord.reviewerId).toBe(reviewerId);
      expect(reviewRecord.taskState).toBe('ready_for_delivery');

      // Human delivery approval bound to canonical actionDigest
      const actionDigest = computeDeliveryActionDigest({
        projectId,
        taskId: task.id,
        revision: 1,
        sourceDigest,
        reviewId: reviewRecord.id,
        evidenceDigest: qaDigest,
      });
      const pendingApproval = await requestHumanApproval(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        revision: 1,
        actionDigest,
      });
      const decidedApproval = await decideHumanApproval(engDb, ownerActor, {
        projectId,
        approvalId: pendingApproval.id,
        expectedActionDigest: actionDigest,
        decision: 'approved',
      });
      expect(decidedApproval.state).toBe('approved');

      // Deliver revision 1 -> completed
      const delivery = await deliverReviewedTask(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        revision: 1,
        sourceDigest,
        currentTargetBranchHeadSha: baseCommitSha,
        reviewId: reviewRecord.id,
        approvalId: decidedApproval.id,
      });
      expect(delivery.taskState).toBe('completed');
      expect(delivery.revision).toBe(1);
      expect(delivery.reviewId).toBe(reviewRecord.id);

      // Terminal state guard: completed task rejects both implementing and cancellation transitions
      await expect(
        transitionTaskToImplementing(engDb, ownerActor, {
          projectId,
          taskId: task.id,
          leaseEpoch,
          expectedStateVersion: delivery.stateVersion,
        }),
      ).rejects.toMatchObject({ problem: { code: 'STATE_TRANSITION_REJECTED', status: 409 } });

      await expect(
        requestTaskCancellation(engDb, ownerActor, {
          projectId,
          taskId: task.id,
          reason: 'cannot_cancel_completed',
        }),
      ).rejects.toMatchObject({ problem: { code: 'INVALID_CANCEL_TRANSITION', status: 409 } });
    } finally {
      removeScopedWorktree(repoDir, worktree.worktreePath);
    }
  });

  it('enforces SEC-03 and SEC-12 negative gates: tampered digests, self-review, unapproved delivery FK, and stale base commit', async () => {
    const task = await createDurableTask(engDb, ownerActor, projectId, {
      requirement: 'SEC-03 and SEC-12 negative gate verification',
      controlMode: 'copilot',
    });
    await transitionTaskToImplementing(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      leaseEpoch,
      expectedStateVersion: task.stateVersion,
    });

    const baseSha = 'a'.repeat(40);
    const sourceDigest = sha256Hex('synthetic-diff-v1');
    await submitTaskRevision(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      leaseEpoch,
      baseCommitSha: baseSha,
      sourceDigest,
      authorPrincipalIds: [ownerId],
    });

    // 1. Tampered QA digest rejected (SEC-03)
    const qaPath = join(tempRoot, `qa-neg-${task.id}.txt`);
    const actualQaDigest = writeArtifactAtomically(qaPath, Buffer.from('real-qa-output', 'utf8'));
    const fakeDigest = 'f'.repeat(64);
    await expect(
      recordQaEvidence(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        revision: 1,
        kind: 'unit_test',
        artifactPath: qaPath,
        expectedDigest: fakeDigest,
        passed: true,
      }),
    ).rejects.toMatchObject({ problem: { code: 'INVALID_EVIDENCE_DIGEST', status: 422 } });

    // Record real QA so task enters in_review
    await recordQaEvidence(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      revision: 1,
      kind: 'unit_test',
      artifactPath: qaPath,
      expectedDigest: actualQaDigest,
      passed: true,
    });

    // 2. Self-review rejected at service layer (SEC-12)
    await expect(
      submitIndependentReview(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        revision: 1,
        sourceDigest,
        evidenceDigest: actualQaDigest,
        outcome: 'approved',
        findings: {},
      }),
    ).rejects.toMatchObject({ problem: { code: 'SELF_REVIEW_FORBIDDEN', status: 403 } });

    // 3. Direct SQL self-review bypass rejected by DB trigger trg_prevent_self_review (SEC-12)
    let selfReviewSqlErr: unknown;
    try {
      await withActorTransaction(engDb, ownerActor, async (tx) => {
        await tx.execute(
          `insert into eng.reviews (id, project_id, task_id, reviewer_id, revision, source_digest, evidence_digest, outcome, findings)
           values ('${randomUUID()}', '${projectId}', '${task.id}', '${ownerId}', 1, '${sourceDigest}', '${actualQaDigest}', 'approved', '{}'::jsonb)`,
        );
      });
    } catch (err) {
      selfReviewSqlErr = err;
    }
    const selfReviewCause =
      selfReviewSqlErr instanceof Error
        ? `${selfReviewSqlErr.message} ${String(selfReviewSqlErr.cause ?? '')}`
        : String(selfReviewSqlErr);
    expect(selfReviewCause).toMatch(/SELF_REVIEW_FORBIDDEN/i);

    // 4. Tampered evidenceDigest in review rejected (SEC-03)
    await expect(
      submitIndependentReview(engDb, reviewerActor, {
        projectId,
        taskId: task.id,
        revision: 1,
        sourceDigest,
        evidenceDigest: fakeDigest,
        outcome: 'approved',
        findings: {},
      }),
    ).rejects.toMatchObject({ problem: { code: 'EVIDENCE_DIGEST_MISMATCH', status: 422 } });

    // 5. Unapproved review ('changes_requested') cannot be delivered via direct SQL FK (SEC-12)
    const rejectedReviewId = randomUUID();
    await withActorTransaction(engDb, reviewerActor, async (tx) => {
      await tx.execute(
        `insert into eng.reviews (id, project_id, task_id, reviewer_id, revision, source_digest, evidence_digest, outcome, findings)
         values ('${rejectedReviewId}', '${projectId}', '${task.id}', '${reviewerId}', 1, '${sourceDigest}', '${actualQaDigest}', 'changes_requested', '{}'::jsonb)`,
      );
    });
    let fkSqlErr: unknown;
    try {
      await withActorTransaction(engDb, ownerActor, async (tx) => {
        await tx.execute(
          `insert into eng.deliveries (id, project_id, task_id, revision, review_id, review_outcome, manifest_digest)
           values ('${randomUUID()}', '${projectId}', '${task.id}', 1, '${rejectedReviewId}', 'approved', '${sha256Hex('fake-delivery')}')`,
        );
      });
    } catch (err) {
      fkSqlErr = err;
    }
    const fkCause =
      fkSqlErr instanceof Error
        ? `${fkSqlErr.message} ${String(fkSqlErr.cause ?? '')}`
        : String(fkSqlErr);
    expect(fkCause).toMatch(/foreign key constraint/i);

    // Approve properly under distinct reviewer
    const approvedReview = await submitIndependentReview(engDb, reviewerActor, {
      projectId,
      taskId: task.id,
      revision: 1,
      sourceDigest,
      evidenceDigest: actualQaDigest,
      outcome: 'approved',
      findings: { verdict: 'APPROVED' },
    });

    // 6. Tampered approval actionDigest rejected (SEC-03)
    const actionDigest = computeDeliveryActionDigest({
      projectId,
      taskId: task.id,
      revision: 1,
      sourceDigest,
      reviewId: approvedReview.id,
      evidenceDigest: actualQaDigest,
    });
    const pending = await requestHumanApproval(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      revision: 1,
      actionDigest,
    });
    await expect(
      decideHumanApproval(engDb, ownerActor, {
        projectId,
        approvalId: pending.id,
        expectedActionDigest: fakeDigest,
        decision: 'approved',
      }),
    ).rejects.toMatchObject({ problem: { code: 'APPROVAL_DIGEST_MISMATCH', status: 409 } });

    // Approve cleanly, then verify stale target branch HEAD blocks delivery
    const approved = await decideHumanApproval(engDb, ownerActor, {
      projectId,
      approvalId: pending.id,
      expectedActionDigest: actionDigest,
      decision: 'approved',
    });
    const advancedHeadSha = 'b'.repeat(40);
    await expect(
      deliverReviewedTask(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        revision: 1,
        sourceDigest,
        currentTargetBranchHeadSha: advancedHeadSha,
        reviewId: approvedReview.id,
        approvalId: approved.id,
      }),
    ).rejects.toMatchObject({ problem: { code: 'STALE_BASE_COMMIT', status: 409 } });
  });

  it('invalidates stale reviews and approvals when revision_changed occurs', async () => {
    const task = await createDurableTask(engDb, ownerActor, projectId, {
      requirement: 'Stale review and approval invalidation test',
      controlMode: 'copilot',
    });
    await transitionTaskToImplementing(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      leaseEpoch,
      expectedStateVersion: task.stateVersion,
    });

    const baseSha = 'c'.repeat(40);
    const digestV1 = sha256Hex('source-v1');
    await submitTaskRevision(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      leaseEpoch,
      baseCommitSha: baseSha,
      sourceDigest: digestV1,
      authorPrincipalIds: [ownerId],
    });

    const qaV1Path = join(tempRoot, `qa-v1-${task.id}.txt`);
    const qaV1Digest = writeArtifactAtomically(qaV1Path, Buffer.from('qa-v1-pass', 'utf8'));
    await recordQaEvidence(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      revision: 1,
      kind: 'unit_test',
      artifactPath: qaV1Path,
      expectedDigest: qaV1Digest,
      passed: true,
    });

    const rev1Review = await submitIndependentReview(engDb, reviewerActor, {
      projectId,
      taskId: task.id,
      revision: 1,
      sourceDigest: digestV1,
      evidenceDigest: qaV1Digest,
      outcome: 'approved',
      findings: {},
    });
    const actionDigestV1 = computeDeliveryActionDigest({
      projectId,
      taskId: task.id,
      revision: 1,
      sourceDigest: digestV1,
      reviewId: rev1Review.id,
      evidenceDigest: qaV1Digest,
    });
    const reqV1 = await requestHumanApproval(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      revision: 1,
      actionDigest: actionDigestV1,
    });
    const approvedV1 = await decideHumanApproval(engDb, ownerActor, {
      projectId,
      approvalId: reqV1.id,
      expectedActionDigest: actionDigestV1,
      decision: 'approved',
    });

    // Source changes while ready_for_delivery -> revision_changed invalidates prior gates!
    const digestV2 = sha256Hex('source-v2-modified');
    const rev2 = await submitTaskRevision(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      leaseEpoch,
      baseCommitSha: baseSha,
      sourceDigest: digestV2,
      authorPrincipalIds: [ownerId],
    });
    expect(rev2.revision).toBe(2);
    expect(rev2.state).toBe('verifying');

    // Verify revision 1 approval was automatically revoked
    const revokedCheck = await withActorTransaction(engDb, ownerActor, async (tx) =>
      tx.select().from(approvals).where(eq(approvals.id, approvedV1.id)).limit(1),
    );
    expect(revokedCheck[0]?.state).toBe('revoked');

    // Attempting to deliver with revision 1 review/approval fails closed
    await expect(
      deliverReviewedTask(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        revision: 1,
        sourceDigest: digestV1,
        currentTargetBranchHeadSha: baseSha,
        reviewId: rev1Review.id,
        approvalId: approvedV1.id,
      }),
    ).rejects.toMatchObject({ problem: { code: 'DELIVERY_GATE_FAILED', status: 409 } });
  });

  it('enforces REC-02 side-effect crash window reconciliation without blind replay', async () => {
    const task = await createDurableTask(engDb, ownerActor, projectId, {
      requirement: 'REC-02 side-effect reconciliation test',
      controlMode: 'copilot',
    });
    await transitionTaskToImplementing(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      leaseEpoch,
      expectedStateVersion: task.stateVersion,
    });

    const idemKey = `rec02-${randomUUID()}`;
    const started = await beginSideEffectCommand(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      deviceId,
      idempotencyKey: idemKey,
      action: 'git.apply_patch',
      payload: { patchId: 'p-1' },
      expectedRevision: 0,
      leaseEpoch,
    });
    expect(started.replayed).toBe(false);
    expect(started.command.state).toBe('running');

    // Crash window between external effect and receipt commit -> uncertain
    const uncertain = await markCommandUncertain(engDb, ownerActor, {
      projectId,
      commandId: started.command.id,
      reason: 'process_killed_before_receipt_commit',
    });
    expect(uncertain.state).toBe('uncertain');

    // Resending same idempotencyKey MUST NOT blindly replay
    await expect(
      beginSideEffectCommand(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        deviceId,
        idempotencyKey: idemKey,
        action: 'git.apply_patch',
        payload: { patchId: 'p-1' },
        expectedRevision: 0,
        leaseEpoch,
      }),
    ).rejects.toMatchObject({
      problem: {
        code: 'UNCERTAIN_EFFECT_REQUIRES_RECONCILIATION',
        status: 409,
      },
    });

    // Reconciling 'unknown' blocks parent task for Owner intervention
    const unknownRecon = await reconcileSideEffectCommand(engDb, ownerActor, {
      projectId,
      commandId: started.command.id,
      leaseEpoch,
      observedOutcome: 'unknown',
    });
    expect(unknownRecon.taskBlocked).toBe(true);
    expect(unknownRecon.command.state).toBe('uncertain');

    const taskAfterUnknown = await withActorTransaction(engDb, ownerActor, async (tx) =>
      tx.select().from(tasks).where(eq(tasks.id, task.id)).limit(1),
    );
    expect(taskAfterUnknown[0]?.state).toBe('blocked');
    expect(taskAfterUnknown[0]?.pauseOrBlockReason).toBe('uncertain_side_effect');

    // Once external effect is verified as applied, reconciliation transitions command to succeeded
    const appliedRecon = await reconcileSideEffectCommand(engDb, ownerActor, {
      projectId,
      commandId: started.command.id,
      leaseEpoch,
      observedOutcome: 'applied',
      externalReceipt: { commitSha: 'd'.repeat(40) },
    });
    expect(appliedRecon.command.state).toBe('succeeded');
    expect(appliedRecon.taskBlocked).toBe(false);

    // Re-submitting same idempotencyKey now returns cached succeeded receipt safely
    const replayed = await beginSideEffectCommand(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      deviceId,
      idempotencyKey: idemKey,
      action: 'git.apply_patch',
      payload: { patchId: 'p-1' },
      expectedRevision: 0,
      leaseEpoch,
    });
    expect(replayed.replayed).toBe(true);
    expect(replayed.command.state).toBe('succeeded');
  });

  it('enforces REC-03 corrupted checkpoint block and REC-07 cancellation non-resume on restart', async () => {
    const task = await createDurableTask(engDb, ownerActor, projectId, {
      requirement: 'REC-03 and REC-07 checkpoint integrity and cancel non-resume',
      controlMode: 'copilot',
    });
    await transitionTaskToImplementing(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      leaseEpoch,
      expectedStateVersion: task.stateVersion,
    });

    const cpPath = join(tempRoot, `cp-rec03-${task.id}.json`);
    const cp = await writeVerifiedCheckpoint(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      leaseEpoch,
      revision: 0,
      artifactPath: cpPath,
      checkpointState: { safeStep: 'step-2', remainingBudget: 1200 },
    });

    // Valid checkpoint reloads cleanly on restart
    const loaded = await loadAndVerifyCheckpoint(engDb, ownerActor, cp.id);
    expect(loaded.state).toEqual({ safeStep: 'step-2', remainingBudget: 1200 });

    // REC-03: Corrupt 1 byte of checkpoint artifact on disk -> fails closed
    writeFileSync(cpPath, '{"safeStep":"step-2","remainingBudget":9999}', 'utf8');
    await expect(loadAndVerifyCheckpoint(engDb, ownerActor, cp.id)).rejects.toMatchObject({
      problem: { code: 'CHECKPOINT_CORRUPTED', status: 422 },
    });

    // Restore valid checkpoint bytes on disk (canonical key order), then trigger REC-07 cancellation
    writeArtifactAtomically(
      cpPath,
      Buffer.from(JSON.stringify({ remainingBudget: 1200, safeStep: 'step-2' }), 'utf8'),
    );
    const cancelReq = await requestTaskCancellation(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      reason: 'owner_cancelled_mid_run',
    });
    expect(cancelReq.state).toBe('cancel_requested');
    expect(cancelReq.cancelIntent).toBe(true);

    // REC-07: Restarting with cancel_intent = true permanently blocks automatic checkpoint resume
    await expect(loadAndVerifyCheckpoint(engDb, ownerActor, cp.id)).rejects.toMatchObject({
      problem: { code: 'CANCEL_INTENT_BLOCKS_RESUME', status: 409 },
    });

    // Confirm stop uncertain -> blocked with cancel_intent = true and resume_target_state = null
    const uncertainStop = await confirmTaskStopped(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      verified: false,
      details: 'child_process_status_unknown',
    });
    expect(uncertainStop.state).toBe('blocked');
    expect(uncertainStop.cancelIntent).toBe(true);

    const blockedRow = await withActorTransaction(engDb, ownerActor, async (tx) =>
      tx.select().from(tasks).where(eq(tasks.id, task.id)).limit(1),
    );
    expect(blockedRow[0]?.cancelIntent).toBe(true);
    expect(blockedRow[0]?.resumeTargetState).toBeNull();

    // Even in blocked state, cancel_intent = true continues to block checkpoint resume
    let caught: unknown;
    try {
      await loadAndVerifyCheckpoint(engDb, ownerActor, cp.id);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RunnerProblemError);
    expect((caught as RunnerProblemError).problem.code).toBe('CANCEL_INTENT_BLOCKS_RESUME');
  });
});
