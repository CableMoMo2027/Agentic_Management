import type { LocalOfficeActivity, TaskState } from '@agentic-management/contracts';
import {
  AVATAR_PRESETS,
  type AvatarStatusKind,
  DEFAULT_OFFICE_MAP_LAYOUT,
  type ModularAvatarConfig,
} from './asset-manifest.js';
import type { OfficeFrameStateStore } from './frame-state.js';

export type LogicalAgentRole =
  | 'project_manager'
  | 'tech_lead'
  | 'backend_developer'
  | 'frontend_developer'
  | 'qa_engineer'
  | 'ux_ui_designer'
  | 'specialist';

export type DepartmentId = 'management' | 'architecture' | 'engineering' | 'quality' | 'design';

export type AgentActivityProjection =
  | 'idle'
  | 'planning'
  | 'coding'
  | 'testing'
  | 'reviewing'
  | 'waiting'
  | 'offline'
  | 'error';

export type OfficeEventSource = 'runner_authoritative' | 'simulated_fixture';

export interface RunnerOfficeEvent {
  readonly eventId: string;
  readonly workspaceId: string;
  readonly workspaceEpoch: number;
  readonly sequenceNumber: number;
  readonly source: OfficeEventSource;
  readonly agentId: string;
  readonly role: LogicalAgentRole;
  readonly taskId: string | null;
  readonly taskState: TaskState | null;
  readonly revision: number;
  readonly modelLabel?: string;
  readonly reason?: string;
  readonly occurredAt: string;
}

export interface AgentOfficeProjection {
  readonly agentId: string;
  readonly displayName: string;
  readonly role: LogicalAgentRole;
  readonly departmentId: DepartmentId;
  readonly permissionScope: string;
  readonly avatar: ModularAvatarConfig;
  readonly taskId: string | null;
  readonly taskState: TaskState | null;
  readonly revision: number;
  readonly run?: LocalOfficeActivity['desks'][number];
  readonly compactLabel?: string;
  readonly modelLabel: string;
  readonly activity: AgentActivityProjection;
  readonly avatarStatus: AvatarStatusKind;
  readonly allowProgressAnimation: boolean;
  readonly ambientCosmeticOnly: boolean;
  readonly source: OfficeEventSource;
  readonly reason: string | null;
  readonly tileX: number;
  readonly tileY: number;
}

export interface CosmeticFurnitureItem {
  readonly id: string;
  readonly kind: 'desk' | 'plant' | 'whiteboard' | 'sofa';
  readonly departmentId: DepartmentId;
  readonly tileX: number;
  readonly tileY: number;
}

export interface DepartmentLayoutConfig {
  readonly departmentId: DepartmentId;
  readonly label: string;
  readonly anchorTileX: number;
  readonly anchorTileY: number;
  readonly cosmeticOnly: true;
}

export interface MvpOfficeCustomizationScope {
  readonly cosmeticLayoutOnly: true;
  readonly fullMapEditorDeferredFromMvp: true;
  readonly altersPermissions: false;
  readonly altersTaskIdentity: false;
}

export const MVP_OFFICE_CUSTOMIZATION_SCOPE: MvpOfficeCustomizationScope = {
  cosmeticLayoutOnly: true,
  fullMapEditorDeferredFromMvp: true,
  altersPermissions: false,
  altersTaskIdentity: false,
} as const;

export interface MappedTaskVisualState {
  readonly activity: AgentActivityProjection;
  readonly avatarStatus: AvatarStatusKind;
  readonly allowProgressAnimation: boolean;
  readonly ambientCosmeticOnly: boolean;
}

/**
 * Pure mapping from authoritative runner `TaskState` + connectivity to office visual state.
 * Never fabricates progress when offline or idle.
 */
export function mapTaskStateToOfficeProjection(
  taskState: TaskState | null,
  role: LogicalAgentRole,
  runnerOnline: boolean,
): MappedTaskVisualState {
  if (!runnerOnline) {
    return {
      activity: 'offline',
      avatarStatus: 'waiting',
      allowProgressAnimation: false,
      ambientCosmeticOnly: false,
    };
  }

  if (taskState === null || taskState === 'cancelled') {
    return {
      activity: 'idle',
      avatarStatus: 'idle',
      allowProgressAnimation: false,
      ambientCosmeticOnly: true,
    };
  }

  switch (taskState) {
    case 'draft':
    case 'discovery':
    case 'planned':
      return {
        activity: 'planning',
        avatarStatus: 'waiting',
        allowProgressAnimation: false,
        ambientCosmeticOnly: false,
      };
    case 'queued':
    case 'pause_requested':
    case 'paused':
    case 'changes_requested':
    case 'ready_for_delivery':
      return {
        activity: 'waiting',
        avatarStatus: 'waiting',
        allowProgressAnimation: false,
        ambientCosmeticOnly: false,
      };
    case 'implementing':
      return {
        activity: 'coding',
        avatarStatus: 'working',
        allowProgressAnimation: true,
        ambientCosmeticOnly: false,
      };
    case 'verifying':
      return {
        activity: role === 'qa_engineer' ? 'testing' : 'coding',
        avatarStatus: 'working',
        allowProgressAnimation: true,
        ambientCosmeticOnly: false,
      };
    case 'in_review':
      return {
        activity: 'reviewing',
        avatarStatus: 'review',
        allowProgressAnimation: true,
        ambientCosmeticOnly: false,
      };
    case 'blocked':
    case 'failed':
    case 'cancel_requested':
      return {
        activity: 'error',
        avatarStatus: 'blocked',
        allowProgressAnimation: false,
        ambientCosmeticOnly: false,
      };
    case 'completed':
      return {
        activity: 'idle',
        avatarStatus: 'delivered',
        allowProgressAnimation: false,
        ambientCosmeticOnly: true,
      };
  }
}

export interface OfficeStateApplyResult {
  readonly applied: boolean;
  readonly reason:
    | 'applied'
    | 'stale_workspace_or_epoch'
    | 'stale_sequence'
    | 'sequence_gap_resync_required'
    | 'unknown_agent';
  readonly resyncRequired: boolean;
}

const DEFAULT_DEPARTMENTS: readonly DepartmentLayoutConfig[] = [
  {
    departmentId: 'management',
    label: 'Management',
    anchorTileX: 3,
    anchorTileY: 6,
    cosmeticOnly: true,
  },
  {
    departmentId: 'architecture',
    label: 'Architecture & Review',
    anchorTileX: 17,
    anchorTileY: 3,
    cosmeticOnly: true,
  },
  {
    departmentId: 'engineering',
    label: 'Engineering',
    anchorTileX: 7,
    anchorTileY: 6,
    cosmeticOnly: true,
  },
  {
    departmentId: 'quality',
    label: 'Quality Assurance',
    anchorTileX: 17,
    anchorTileY: 10,
    cosmeticOnly: true,
  },
  {
    departmentId: 'design',
    label: 'UX/UI Design',
    anchorTileX: 4,
    anchorTileY: 12,
    cosmeticOnly: true,
  },
];

const DESK_ROLES = {
  pm: 'project_manager',
  tech_lead: 'tech_lead',
  backend: 'backend_developer',
  frontend: 'frontend_developer',
  qa: 'qa_engineer',
  ux_ui: 'ux_ui_designer',
  specialist: 'specialist',
} as const;

const DESK_LABELS: Record<LogicalAgentRole, string> = {
  project_manager: 'PM',
  tech_lead: 'Lead',
  backend_developer: 'BE',
  frontend_developer: 'FE',
  qa_engineer: 'QA',
  ux_ui_designer: 'UX',
  specialist: 'Spec',
};

const DEFAULT_AGENT_ROSTER: readonly {
  readonly agentId: string;
  readonly displayName: string;
  readonly role: LogicalAgentRole;
  readonly departmentId: DepartmentId;
  readonly permissionScope: string;
  readonly presetIndex: number;
  readonly offsetX: number;
  readonly offsetY: number;
}[] = [
  {
    agentId: 'agent-pm',
    displayName: 'Project Manager',
    role: 'project_manager',
    departmentId: 'management',
    permissionScope: 'plan:write,task:dag',
    presetIndex: 3,
    offsetX: 0,
    offsetY: 0,
  },
  {
    agentId: 'agent-tl',
    displayName: 'Tech Lead',
    role: 'tech_lead',
    departmentId: 'architecture',
    permissionScope: 'review:independent,gate:verify',
    presetIndex: 0,
    offsetX: 0,
    offsetY: 0,
  },
  {
    agentId: 'agent-be',
    displayName: 'Backend Developer',
    role: 'backend_developer',
    departmentId: 'engineering',
    permissionScope: 'worktree:scoped,sandbox:exec',
    presetIndex: 1,
    offsetX: -1,
    offsetY: 0,
  },
  {
    agentId: 'agent-fe',
    displayName: 'Frontend Developer',
    role: 'frontend_developer',
    departmentId: 'engineering',
    permissionScope: 'worktree:scoped,ui:build',
    presetIndex: 2,
    offsetX: 2,
    offsetY: 0,
  },
  {
    agentId: 'agent-qa',
    displayName: 'QA Engineer',
    role: 'qa_engineer',
    departmentId: 'quality',
    permissionScope: 'test:verify,evidence:record',
    presetIndex: 4,
    offsetX: 0,
    offsetY: 0,
  },
  {
    agentId: 'agent-ux',
    displayName: 'UX/UI Designer',
    role: 'ux_ui_designer',
    departmentId: 'design',
    permissionScope: 'design:tokens,a11y:audit',
    presetIndex: 5,
    offsetX: 0,
    offsetY: 0,
  },
  {
    agentId: 'agent-specialist',
    displayName: 'Specialist',
    role: 'specialist',
    departmentId: 'engineering',
    permissionScope: 'task:scoped',
    presetIndex: 3,
    offsetX: 2,
    offsetY: 2,
  },
];

/**
 * Integrates authoritative runner task/agent events into the 2D virtual office projection
 * and isolated `OfficeFrameStateStore` (`P05-02`).
 */
export class AiOfficeStateController {
  readonly customizationScope: MvpOfficeCustomizationScope = MVP_OFFICE_CUSTOMIZATION_SCOPE;

  private workspaceId: string;
  private workspaceEpoch: number;
  private runnerOnline = true;
  private lastAppliedSequence = 0;
  private resyncRequired = false;
  private selectedAgentId: string | null = 'agent-be';

  private readonly departments = new Map<DepartmentId, DepartmentLayoutConfig>();
  private readonly furniture = new Map<string, CosmeticFurnitureItem>();
  private readonly agents = new Map<string, AgentOfficeProjection>();
  private readonly renderedAgents = new Set<string>();
  private readonly frameStore: OfficeFrameStateStore | null;

  constructor(options: {
    readonly workspaceId: string;
    readonly workspaceEpoch: number;
    readonly frameStore?: OfficeFrameStateStore;
    readonly runnerOnline?: boolean;
  }) {
    this.workspaceId = options.workspaceId;
    this.workspaceEpoch = options.workspaceEpoch;
    this.frameStore = options.frameStore ?? null;
    this.runnerOnline = options.runnerOnline ?? true;

    for (const dept of DEFAULT_DEPARTMENTS) {
      this.departments.set(dept.departmentId, dept);
    }

    this.initializeRoster();
    this.syncToFrameStore();
  }

  private initializeRoster(): void {
    this.agents.clear();
    for (const entry of DEFAULT_AGENT_ROSTER) {
      const dept = this.departments.get(entry.departmentId);
      const preset = AVATAR_PRESETS[entry.presetIndex] ?? AVATAR_PRESETS[0];
      if (!dept || !preset) continue;
      const mapped = mapTaskStateToOfficeProjection(null, entry.role, this.runnerOnline);
      this.agents.set(entry.agentId, {
        agentId: entry.agentId,
        displayName: entry.displayName,
        role: entry.role,
        departmentId: entry.departmentId,
        permissionScope: entry.permissionScope,
        avatar: preset,
        taskId: null,
        taskState: null,
        revision: 0,
        modelLabel: 'unassigned',
        activity: mapped.activity,
        avatarStatus: mapped.avatarStatus,
        allowProgressAnimation: mapped.allowProgressAnimation,
        ambientCosmeticOnly: mapped.ambientCosmeticOnly,
        source: 'runner_authoritative',
        reason: null,
        tileX: dept.anchorTileX + entry.offsetX,
        tileY: dept.anchorTileY + entry.offsetY,
      });
    }
  }

  resetWorkspace(workspaceId: string, workspaceEpoch: number): void {
    this.workspaceId = workspaceId;
    this.workspaceEpoch = workspaceEpoch;
    this.lastAppliedSequence = 0;
    this.resyncRequired = false;
    this.initializeRoster();
    this.syncToFrameStore();
  }

  applyProjectActivity(snapshot: LocalOfficeActivity | null): void {
    this.runnerOnline = snapshot !== null;
    const previous = new Map(this.agents);
    this.initializeRoster();
    for (const [id, agent] of this.agents) {
      const avatar = previous.get(id)?.avatar;
      if (avatar) this.agents.set(id, { ...agent, avatar });
    }
    if (snapshot) {
      const templates = new Map(this.listAgents().map((agent) => [agent.role, agent]));
      for (const run of snapshot.desks) {
        const role = DESK_ROLES[run.role];
        const template = templates.get(role);
        if (!template) continue;
        this.agents.delete(template.agentId);
        const status = mapTaskStateToOfficeProjection(run.taskState, role, true);
        const working = run.runState === 'running' && status.allowProgressAnimation;
        this.agents.set(run.agentId, {
          ...template,
          agentId: run.agentId,
          displayName: `${template.displayName} · ${run.agentId.slice(0, 8)}`,
          avatar: previous.get(run.agentId)?.avatar ?? template.avatar,
          run,
          taskId: run.taskId,
          taskState: run.taskState,
          revision: run.revision,
          ...(run.pendingApproval || run.runState === 'uncertain'
            ? mapTaskStateToOfficeProjection('paused', role, true)
            : status.allowProgressAnimation && !working
              ? mapTaskStateToOfficeProjection(null, role, true)
              : status),
        });
      }
      const ordered = this.listAgents().toSorted(
        (left, right) =>
          left.role.localeCompare(right.role) || left.agentId.localeCompare(right.agentId),
      );
      for (const [index, agent] of ordered.entries()) {
        this.agents.set(agent.agentId, {
          ...agent,
          compactLabel: `${DESK_LABELS[agent.role]}${agent.run ? ` ${agent.agentId.slice(0, 5)}` : ''}`,
          tileX: 1.75 + (index % 6) * 3.8,
          tileY: 3 + Math.floor(index / 6) * 2,
        });
      }
    }
    if (!this.getSelectedAgent()) {
      this.selectedAgentId = snapshot?.desks[0]?.agentId ?? 'agent-be';
    }
    this.syncToFrameStore();
  }

  setAgentAvatar(agentId: string, avatar: ModularAvatarConfig): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    this.agents.set(agentId, { ...agent, avatar });
    this.syncToFrameStore();
  }

  setRunnerOnline(online: boolean): void {
    this.runnerOnline = online;
    for (const [id, agent] of this.agents.entries()) {
      const mapped = mapTaskStateToOfficeProjection(agent.taskState, agent.role, online);
      this.agents.set(id, {
        ...agent,
        activity: mapped.activity,
        avatarStatus: mapped.avatarStatus,
        allowProgressAnimation: mapped.allowProgressAnimation,
        ambientCosmeticOnly: mapped.ambientCosmeticOnly,
        reason: online ? agent.reason : 'runner_offline_no_fake_progress',
      });
    }
    this.syncToFrameStore();
  }

  applyRunnerEvent(event: RunnerOfficeEvent): OfficeStateApplyResult {
    if (event.workspaceId !== this.workspaceId || event.workspaceEpoch !== this.workspaceEpoch) {
      return {
        applied: false,
        reason: 'stale_workspace_or_epoch',
        resyncRequired: this.resyncRequired,
      };
    }

    if (event.sequenceNumber <= this.lastAppliedSequence) {
      return {
        applied: false,
        reason: 'stale_sequence',
        resyncRequired: this.resyncRequired,
      };
    }

    if (event.sequenceNumber > this.lastAppliedSequence + 1) {
      this.resyncRequired = true;
      return {
        applied: false,
        reason: 'sequence_gap_resync_required',
        resyncRequired: true,
      };
    }

    const existing = this.agents.get(event.agentId);
    if (!existing) {
      return {
        applied: false,
        reason: 'unknown_agent',
        resyncRequired: this.resyncRequired,
      };
    }

    const mapped = mapTaskStateToOfficeProjection(
      event.taskState,
      existing.role,
      this.runnerOnline,
    );
    this.agents.set(event.agentId, {
      ...existing,
      taskId: event.taskId,
      taskState: event.taskState,
      revision: event.revision,
      modelLabel: event.modelLabel ?? existing.modelLabel,
      activity: mapped.activity,
      avatarStatus: mapped.avatarStatus,
      allowProgressAnimation: mapped.allowProgressAnimation,
      ambientCosmeticOnly: mapped.ambientCosmeticOnly,
      source: event.source,
      reason: this.runnerOnline ? (event.reason ?? null) : 'runner_offline_no_fake_progress',
    });

    this.lastAppliedSequence = event.sequenceNumber;
    this.syncToFrameStore();

    return {
      applied: true,
      reason: 'applied',
      resyncRequired: false,
    };
  }

  /**
   * Resynchronizes office state after a detected event sequence gap using an authoritative snapshot.
   */
  applyAuthoritativeSnapshot(snapshot: {
    readonly workspaceId: string;
    readonly workspaceEpoch: number;
    readonly sequenceNumber: number;
    readonly runnerOnline: boolean;
    readonly events: readonly Omit<RunnerOfficeEvent, 'sequenceNumber'>[];
  }): boolean {
    if (
      snapshot.workspaceId !== this.workspaceId ||
      snapshot.workspaceEpoch !== this.workspaceEpoch
    ) {
      return false;
    }

    this.runnerOnline = snapshot.runnerOnline;
    for (const item of snapshot.events) {
      const existing = this.agents.get(item.agentId);
      if (!existing) continue;
      const mapped = mapTaskStateToOfficeProjection(
        item.taskState,
        existing.role,
        this.runnerOnline,
      );
      this.agents.set(item.agentId, {
        ...existing,
        taskId: item.taskId,
        taskState: item.taskState,
        revision: item.revision,
        modelLabel: item.modelLabel ?? existing.modelLabel,
        activity: mapped.activity,
        avatarStatus: mapped.avatarStatus,
        allowProgressAnimation: mapped.allowProgressAnimation,
        ambientCosmeticOnly: mapped.ambientCosmeticOnly,
        source: item.source,
        reason: this.runnerOnline ? (item.reason ?? null) : 'runner_offline_no_fake_progress',
      });
    }

    this.lastAppliedSequence = snapshot.sequenceNumber;
    this.resyncRequired = false;
    this.syncToFrameStore();
    return true;
  }

  /**
   * Cosmetic department reposition: updates visual tile coordinates ONLY.
   * Structurally incapable of altering role identity, task identity, or permissions.
   */
  moveDepartmentLayout(departmentId: DepartmentId, anchorTileX: number, anchorTileY: number): void {
    const dept = this.departments.get(departmentId);
    if (!dept) return;
    const clampedX = Math.max(1, Math.min(anchorTileX, DEFAULT_OFFICE_MAP_LAYOUT.widthTiles - 2));
    const clampedY = Math.max(1, Math.min(anchorTileY, DEFAULT_OFFICE_MAP_LAYOUT.heightTiles - 2));
    this.departments.set(departmentId, {
      ...dept,
      anchorTileX: clampedX,
      anchorTileY: clampedY,
    });

    for (const rosterEntry of DEFAULT_AGENT_ROSTER) {
      if (rosterEntry.departmentId !== departmentId) continue;
      const current = this.agents.get(rosterEntry.agentId);
      if (!current) continue;
      this.agents.set(rosterEntry.agentId, {
        ...current,
        tileX: clampedX + rosterEntry.offsetX,
        tileY: clampedY + rosterEntry.offsetY,
      });
    }
    this.syncToFrameStore();
  }

  /**
   * Cosmetic furniture placement (MVP customization): never modifies agent rights or task state.
   */
  placeCosmeticFurniture(item: CosmeticFurnitureItem): void {
    this.furniture.set(item.id, item);
  }

  selectAgent(agentId: string | null): void {
    if (agentId === null || this.agents.has(agentId)) {
      this.selectedAgentId = agentId;
    }
  }

  getSelectedAgent(): AgentOfficeProjection | null {
    return this.selectedAgentId ? (this.agents.get(this.selectedAgentId) ?? null) : null;
  }

  listAgents(): readonly AgentOfficeProjection[] {
    return Array.from(this.agents.values());
  }

  listDepartments(): readonly DepartmentLayoutConfig[] {
    return Array.from(this.departments.values());
  }

  listFurniture(): readonly CosmeticFurnitureItem[] {
    return Array.from(this.furniture.values());
  }

  getStatus(): {
    readonly workspaceId: string;
    readonly workspaceEpoch: number;
    readonly runnerOnline: boolean;
    readonly lastAppliedSequence: number;
    readonly resyncRequired: boolean;
    readonly hasSimulatedFixtures: boolean;
  } {
    const hasSimulatedFixtures = Array.from(this.agents.values()).some(
      (a) => a.source === 'simulated_fixture',
    );
    return {
      workspaceId: this.workspaceId,
      workspaceEpoch: this.workspaceEpoch,
      runnerOnline: this.runnerOnline,
      lastAppliedSequence: this.lastAppliedSequence,
      resyncRequired: this.resyncRequired,
      hasSimulatedFixtures,
    };
  }

  private syncToFrameStore(): void {
    if (!this.frameStore) return;
    for (const id of this.renderedAgents) {
      if (!this.agents.has(id)) {
        this.frameStore.removeEntity(id);
        this.renderedAgents.delete(id);
      }
    }
    const tilePx = DEFAULT_OFFICE_MAP_LAYOUT.tileSizePx * DEFAULT_OFFICE_MAP_LAYOUT.renderScale;
    for (const agent of this.agents.values()) {
      const displaySuffix = agent.source === 'simulated_fixture' ? ' [SIM]' : '';
      this.frameStore.upsertEntity({
        entityId: agent.agentId,
        displayName: `${agent.compactLabel ?? agent.displayName}${displaySuffix}`,
        avatar: agent.avatar,
        status: agent.avatarStatus,
        x: (agent.tileX + 0.5) * tilePx,
        y: (agent.tileY + 0.5) * tilePx,
      });
      this.renderedAgents.add(agent.agentId);
    }
  }
}
