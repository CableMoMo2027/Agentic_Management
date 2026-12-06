import { describe, expect, it } from 'vitest';
import {
  AdaptiveRenderBudgetController,
  AiOfficeStateController,
  MVP_OFFICE_CUSTOMIZATION_SCOPE,
  OfficeFrameStateStore,
} from '../../apps/web/src/index.js';

describe('P05-02: Real AI office state integration & PERF-05 adaptive render', () => {
  it('maps live runner events to real work/review/blocked/delivered states and clearly labels simulated fixtures', () => {
    const frameStore = new OfficeFrameStateStore();
    const office = new AiOfficeStateController({
      workspaceId: 'ws-alpha',
      workspaceEpoch: 1,
      frameStore,
      runnerOnline: true,
    });

    // Live authoritative implementing event
    const r1 = office.applyRunnerEvent({
      eventId: 'ev-1',
      workspaceId: 'ws-alpha',
      workspaceEpoch: 1,
      sequenceNumber: 1,
      source: 'runner_authoritative',
      agentId: 'agent-be',
      role: 'backend_developer',
      taskId: 'task-101',
      taskState: 'implementing',
      revision: 2,
      modelLabel: 'gpt-5-codex',
      occurredAt: new Date().toISOString(),
    });
    expect(r1).toEqual({ applied: true, reason: 'applied', resyncRequired: false });

    const be = office.listAgents().find((a) => a.agentId === 'agent-be');
    expect(be?.activity).toBe('coding');
    expect(be?.avatarStatus).toBe('working');
    expect(be?.allowProgressAnimation).toBe(true);
    expect(be?.ambientCosmeticOnly).toBe(false);
    expect(frameStore.getEntity('agent-be')?.nameTag.formattedLabel).toContain('[▶ WORK]');

    // Live in_review event on Tech Lead
    const r2 = office.applyRunnerEvent({
      eventId: 'ev-2',
      workspaceId: 'ws-alpha',
      workspaceEpoch: 1,
      sequenceNumber: 2,
      source: 'runner_authoritative',
      agentId: 'agent-tl',
      role: 'tech_lead',
      taskId: 'task-101',
      taskState: 'in_review',
      revision: 2,
      occurredAt: new Date().toISOString(),
    });
    expect(r2.applied).toBe(true);
    expect(frameStore.getEntity('agent-tl')?.nameTag.formattedLabel).toContain('[◎ REVW]');

    // Blocked state surfaces clearly with zero progress animation
    const r3 = office.applyRunnerEvent({
      eventId: 'ev-3',
      workspaceId: 'ws-alpha',
      workspaceEpoch: 1,
      sequenceNumber: 3,
      source: 'runner_authoritative',
      agentId: 'agent-qa',
      role: 'qa_engineer',
      taskId: 'task-102',
      taskState: 'blocked',
      revision: 1,
      reason: 'repair_budget_exhausted',
      occurredAt: new Date().toISOString(),
    });
    expect(r3.applied).toBe(true);
    const qa = office.listAgents().find((a) => a.agentId === 'agent-qa');
    expect(qa?.avatarStatus).toBe('blocked');
    expect(qa?.allowProgressAnimation).toBe(false);
    expect(frameStore.getEntity('agent-qa')?.nameTag.formattedLabel).toContain('[■ BLKD]');

    // Simulated event fixture is explicitly labeled [SIM] and surfaced in office status
    const r4 = office.applyRunnerEvent({
      eventId: 'ev-4',
      workspaceId: 'ws-alpha',
      workspaceEpoch: 1,
      sequenceNumber: 4,
      source: 'simulated_fixture',
      agentId: 'agent-fe',
      role: 'frontend_developer',
      taskId: 'task-sim-1',
      taskState: 'completed',
      revision: 3,
      occurredAt: new Date().toISOString(),
    });
    expect(r4.applied).toBe(true);
    expect(office.getStatus().hasSimulatedFixtures).toBe(true);
    expect(frameStore.getEntity('agent-fe')?.nameTag.formattedLabel).toContain('[SIM]');
    expect(frameStore.getEntity('agent-fe')?.nameTag.formattedLabel).toContain('[✓ DONE]');
  });

  it('shows offline state with zero fake progress when runner disconnects', () => {
    const frameStore = new OfficeFrameStateStore();
    const office = new AiOfficeStateController({
      workspaceId: 'ws-alpha',
      workspaceEpoch: 1,
      frameStore,
      runnerOnline: true,
    });

    office.applyRunnerEvent({
      eventId: 'ev-1',
      workspaceId: 'ws-alpha',
      workspaceEpoch: 1,
      sequenceNumber: 1,
      source: 'runner_authoritative',
      agentId: 'agent-be',
      role: 'backend_developer',
      taskId: 'task-201',
      taskState: 'implementing',
      revision: 1,
      occurredAt: new Date().toISOString(),
    });
    expect(office.listAgents().find((a) => a.agentId === 'agent-be')?.allowProgressAnimation).toBe(
      true,
    );

    // Runner disconnects -> NO fake progress animation allowed
    office.setRunnerOnline(false);
    for (const agent of office.listAgents()) {
      expect(agent.activity).toBe('offline');
      expect(agent.allowProgressAnimation).toBe(false);
      expect(agent.ambientCosmeticOnly).toBe(false);
    }
    expect(frameStore.getEntity('agent-be')?.nameTag.formattedLabel).toContain('[◷ WAIT]');
  });

  it('drops stale workspace/epoch/sequence events and resyncs cleanly via authoritative snapshot on gaps', () => {
    const office = new AiOfficeStateController({
      workspaceId: 'ws-alpha',
      workspaceEpoch: 2,
      runnerOnline: true,
    });

    // Wrong workspace/epoch dropped
    const wrongEpoch = office.applyRunnerEvent({
      eventId: 'ev-stale-epoch',
      workspaceId: 'ws-alpha',
      workspaceEpoch: 1,
      sequenceNumber: 1,
      source: 'runner_authoritative',
      agentId: 'agent-be',
      role: 'backend_developer',
      taskId: 'task-old',
      taskState: 'implementing',
      revision: 1,
      occurredAt: new Date().toISOString(),
    });
    expect(wrongEpoch).toEqual({
      applied: false,
      reason: 'stale_workspace_or_epoch',
      resyncRequired: false,
    });

    // Sequence 1 applied
    expect(
      office.applyRunnerEvent({
        eventId: 'ev-1',
        workspaceId: 'ws-alpha',
        workspaceEpoch: 2,
        sequenceNumber: 1,
        source: 'runner_authoritative',
        agentId: 'agent-be',
        role: 'backend_developer',
        taskId: 'task-301',
        taskState: 'queued',
        revision: 1,
        occurredAt: new Date().toISOString(),
      }).applied,
    ).toBe(true);

    // Duplicate/stale sequence 1 rejected
    expect(
      office.applyRunnerEvent({
        eventId: 'ev-dup',
        workspaceId: 'ws-alpha',
        workspaceEpoch: 2,
        sequenceNumber: 1,
        source: 'runner_authoritative',
        agentId: 'agent-be',
        role: 'backend_developer',
        taskId: 'task-301',
        taskState: 'implementing',
        revision: 1,
        occurredAt: new Date().toISOString(),
      }).reason,
    ).toBe('stale_sequence');

    // Sequence jump (1 -> 4) flags resyncRequired
    const gap = office.applyRunnerEvent({
      eventId: 'ev-4',
      workspaceId: 'ws-alpha',
      workspaceEpoch: 2,
      sequenceNumber: 4,
      source: 'runner_authoritative',
      agentId: 'agent-be',
      role: 'backend_developer',
      taskId: 'task-301',
      taskState: 'in_review',
      revision: 2,
      occurredAt: new Date().toISOString(),
    });
    expect(gap).toEqual({
      applied: false,
      reason: 'sequence_gap_resync_required',
      resyncRequired: true,
    });
    expect(office.getStatus().resyncRequired).toBe(true);

    // Authoritative snapshot resync clears resyncRequired and restores sequence 4
    const synced = office.applyAuthoritativeSnapshot({
      workspaceId: 'ws-alpha',
      workspaceEpoch: 2,
      sequenceNumber: 4,
      runnerOnline: true,
      events: [
        {
          eventId: 'snap-4',
          workspaceId: 'ws-alpha',
          workspaceEpoch: 2,
          source: 'runner_authoritative',
          agentId: 'agent-be',
          role: 'backend_developer',
          taskId: 'task-301',
          taskState: 'in_review',
          revision: 2,
          occurredAt: new Date().toISOString(),
        },
      ],
    });
    expect(synced).toBe(true);
    expect(office.getStatus().resyncRequired).toBe(false);
    expect(office.getStatus().lastAppliedSequence).toBe(4);
    expect(office.listAgents().find((a) => a.agentId === 'agent-be')?.taskState).toBe('in_review');
  });

  it('ensures cosmetic department/furniture layout changes never alter permissions or task identity', () => {
    const office = new AiOfficeStateController({
      workspaceId: 'ws-alpha',
      workspaceEpoch: 1,
    });

    expect(MVP_OFFICE_CUSTOMIZATION_SCOPE).toEqual({
      cosmeticLayoutOnly: true,
      fullMapEditorDeferredFromMvp: true,
      altersPermissions: false,
      altersTaskIdentity: false,
    });

    office.applyRunnerEvent({
      eventId: 'ev-1',
      workspaceId: 'ws-alpha',
      workspaceEpoch: 1,
      sequenceNumber: 1,
      source: 'runner_authoritative',
      agentId: 'agent-be',
      role: 'backend_developer',
      taskId: 'task-404',
      taskState: 'implementing',
      revision: 4,
      occurredAt: new Date().toISOString(),
    });

    const before = office.listAgents().find((a) => a.agentId === 'agent-be');
    expect(before).toBeDefined();

    office.moveDepartmentLayout('engineering', 11, 8);
    office.placeCosmeticFurniture({
      id: 'furn-plant-1',
      kind: 'plant',
      departmentId: 'engineering',
      tileX: 12,
      tileY: 8,
    });

    const after = office.listAgents().find((a) => a.agentId === 'agent-be');
    expect(after?.tileX).not.toBe(before?.tileX);
    expect(after?.agentId).toBe(before?.agentId);
    expect(after?.role).toBe(before?.role);
    expect(after?.taskId).toBe('task-404');
    expect(after?.revision).toBe(4);
    expect(after?.permissionScope).toBe(before?.permissionScope);
    expect(office.listFurniture()).toHaveLength(1);
  });

  it('enforces PERF-05 adaptive 60/30 FPS hysteresis and offscreen pause transitions', () => {
    const budget = new AdaptiveRenderBudgetController({
      initialMode: 'desktop_60',
      stepDownStreak: 4,
      stepUpStreak: 6,
      stepDownFrameMs: 22,
      stepUpFrameMs: 14,
    });

    // Healthy 60 FPS frames stay at 60 FPS
    for (let i = 0; i < 10; i += 1) {
      budget.recordFrame(15.5);
    }
    expect(budget.getTargetFps()).toBe(60);

    // Sustained slow frames trigger step-down to Economy 30 FPS
    for (let i = 0; i < 4; i += 1) {
      budget.recordFrame(28.0);
    }
    expect(budget.getTargetFps()).toBe(30);

    // Deadband frames (17ms) do NOT oscillate back to 60 FPS (hysteresis)
    for (let i = 0; i < 10; i += 1) {
      budget.recordFrame(17.0);
    }
    expect(budget.getTargetFps()).toBe(30);

    // Sustained fast frames (< 14ms) recover back to Desktop 60 FPS
    for (let i = 0; i < 6; i += 1) {
      budget.recordFrame(11.5);
    }
    expect(budget.getTargetFps()).toBe(60);

    // Offscreen / Engineering Focus pauses to 0 FPS and resumes cleanly
    budget.setOffscreenPaused(true, 'engineering_focus');
    expect(budget.getTargetFps()).toBe(0);
    budget.setOffscreenPaused(false);
    expect(budget.getTargetFps()).toBe(60);

    const report = budget.getReport();
    expect(report.sampleCount).toBe(30);
    expect(report.droppedFrames).toBeGreaterThanOrEqual(4);
    expect(report.p50FrameMs).toBeGreaterThan(0);
    expect(report.p95FrameMs).toBeGreaterThanOrEqual(report.p50FrameMs);
    expect(report.transitions.map((t) => `${t.from}->${t.to}`)).toEqual([
      'desktop_60->economy_30',
      'economy_30->desktop_60',
      'desktop_60->offscreen_paused',
      'offscreen_paused->desktop_60',
    ]);
  });
});
