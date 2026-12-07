import {
  type CreateProjectRequest,
  CreateProjectRequestSchema,
  type CreateWorkspaceRequest,
  CreateWorkspaceRequestSchema,
  IdempotencyKeySchema,
  type Problem,
  ProblemSchema,
  type ProjectSummary,
  ProjectSummarySchema,
  type TaskState,
  TaskStateSchema,
  type WorkspaceSummary,
  WorkspaceSummarySchema,
} from '@agentic-management/contracts';

/**
 * Browser-safe workspace API client (P01-01).
 * Strictly imports only browser-safe `@agentic-management/contracts` (enforced by eslint.config.mjs).
 */
export {
  createLocalEditorClient,
  type LocalApprovalDecisionResult,
  type LocalEditorClientOptions,
  LocalEditorProblemError,
  type LocalFileDocument,
  type LocalFileSaveResult,
  type LocalPtyOutput,
  type LocalPtySession,
  type LocalTaskQualityReport,
  type LocalTreeEntry,
  type LocalWorktreeDiff,
} from './editor-client.js';
export {
  type AgentActivityProjection,
  type AgentOfficeProjection,
  AiOfficeStateController,
  type CosmeticFurnitureItem,
  type DepartmentId,
  type DepartmentLayoutConfig,
  type LogicalAgentRole,
  type MappedTaskVisualState,
  MVP_OFFICE_CUSTOMIZATION_SCOPE,
  type MvpOfficeCustomizationScope,
  mapTaskStateToOfficeProjection,
  type OfficeEventSource,
  type OfficeStateApplyResult,
  type RunnerOfficeEvent,
} from './office/ai-office-state.js';
export {
  type AssetProvenanceRecord,
  AVATAR_PRESETS,
  AVATAR_STATUS_BADGES,
  type AvatarAccessory,
  type AvatarBaseTone,
  type AvatarClothingStyle,
  type AvatarHairStyle,
  type AvatarPreset,
  type AvatarStatusBadge,
  type AvatarStatusKind,
  DEFAULT_OFFICE_MAP_LAYOUT,
  formatAvatarNameTag,
  type ModularAvatarConfig,
  OFFICE_ASSET_MANIFEST,
  type OfficeMapLayout,
  type OfficeSpawnPoint,
  type OfficeZoneKind,
  type OfficeZoneRect,
  type ReadableNameTag,
  type SpriteDirection,
  validateModularAvatarConfig,
  validateOfficeMapLayout,
} from './office/asset-manifest.js';
export {
  type OfficeEntityFrameState,
  OfficeFrameStateStore,
  type OfficeFrameTelemetry,
} from './office/frame-state.js';
export {
  connectOfficeMultiplayerClient,
  type MultiplayerMoveAck,
  type MultiplayerParticipant,
  type MultiplayerSnapshot,
  type OfficeMultiplayerClient,
} from './office/multiplayer-client.js';
export {
  AdaptiveRenderBudgetController,
  type AdaptiveRenderOptions,
  type AdaptiveRenderReport,
  type RenderBudgetMode,
  type RenderBudgetTransition,
} from './office/perf-adaptive-render.js';
export {
  browserPhaserAdapter,
  type OfficeControllerMetrics,
  type PhaserGameHandle,
  type PhaserMountOptions,
  PhaserOfficeController,
  type PhaserRuntimeAdapter,
} from './office/phaser-office-controller.js';
export {
  type AccessibleNotification,
  type InFlightRealtimeEvent,
  mapWorkspaceShortcut,
  type PendingApprovalModalState,
  useWorkspaceEditorStore,
  type WorkspaceEditorState,
  type WorkspaceShellLayout,
  type WorkspaceTaskOption,
} from './workspace-store.js';

export interface WorkspaceClientOptions {
  readonly baseUrl: string;
  readonly getAccessToken: () => string | null;
  readonly fetchImpl?: typeof fetch;
}

export class ApiProblemError extends Error {
  readonly problem: Problem;

  constructor(problem: Problem) {
    super(`${problem.code}: ${problem.title}`);
    this.name = 'ApiProblemError';
    this.problem = problem;
  }
}

export function parseTaskStateForUi(raw: unknown): TaskState {
  return TaskStateSchema.parse(raw);
}

export function createWorkspaceApiClient(options: WorkspaceClientOptions) {
  const fetchFn = options.fetchImpl ?? fetch;

  async function requestJson(path: string, init: RequestInit): Promise<unknown> {
    const token = options.getAccessToken();
    const headers = new Headers(init.headers);
    headers.set('accept', 'application/json');
    if (token) {
      headers.set('authorization', `Bearer ${token}`);
    }

    const res = await fetchFn(`${options.baseUrl.replace(/\/$/, '')}${path}`, {
      ...init,
      headers,
    });
    const payload: unknown = await res.json();
    if (!res.ok) {
      throw new ApiProblemError(ProblemSchema.parse(payload));
    }
    return payload;
  }

  return {
    async listWorkspaces(): Promise<WorkspaceSummary[]> {
      const data = (await requestJson('/v1/workspaces', { method: 'GET' })) as {
        items: unknown[];
      };
      return data.items.map((item) => WorkspaceSummarySchema.parse(item));
    },

    async createWorkspace(
      input: CreateWorkspaceRequest,
      idempotencyKey: string,
    ): Promise<WorkspaceSummary> {
      const body = CreateWorkspaceRequestSchema.parse(input);
      const key = IdempotencyKeySchema.parse(idempotencyKey);
      const data = await requestJson('/v1/workspaces', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify(body),
      });
      return WorkspaceSummarySchema.parse(data);
    },

    async listProjects(workspaceId: string): Promise<ProjectSummary[]> {
      const data = (await requestJson(
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`,
        {
          method: 'GET',
        },
      )) as { items: unknown[] };
      return data.items.map((item) => ProjectSummarySchema.parse(item));
    },

    async createProject(
      input: CreateProjectRequest,
      idempotencyKey: string,
    ): Promise<ProjectSummary> {
      const body = CreateProjectRequestSchema.parse(input);
      const key = IdempotencyKeySchema.parse(idempotencyKey);
      const data = await requestJson('/v1/projects', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify(body),
      });
      return ProjectSummarySchema.parse(data);
    },
  };
}
