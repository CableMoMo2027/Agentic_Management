import { parseServerEnv } from '@agentic-management/config';
import { type Problem, ProblemSchema } from '@agentic-management/contracts';
import { DATABASE_SCHEMAS } from '@agentic-management/database';

export { type CreateApiAppOptions, createApiApp } from './app.js';
export {
  type AuthenticatedPrincipal,
  issueLocalDevelopmentToken,
  type JwtAuthConfig,
  verifyBearerJwt,
} from './auth.js';
export {
  AccountLinkService,
  type LinkedAccountRecord,
  publishAllowedCloudProjection,
  readSharedProjectStatus,
  type SharedProjectStatusResult,
  signAccountLinkChallenge,
} from './cloud-admission.js';
export {
  type AgentConsultationSession,
  type ConsultationMode,
  type ConsultationUtteranceResult,
  HumanAiConsultationController,
  type SpeechProviderConsent,
  type SpeechProviderKind,
} from './human-ai-consultation.js';
export { ProblemException, ProblemExceptionFilter } from './problem.js';
export {
  ALLOWLISTED_SYNC_FIELDS,
  type AllowedStatusProjectionPayload,
  type AuthorityLeaseHistoryRow,
  type InboxApplyResult,
  type InboxApplyStatus,
  ResilientAuthorityController,
  SelectiveSyncInbox,
  SelectiveSyncOutbox,
  type StoredStatusProjection,
  type SyncOutboxEvent,
  validateAllowlistedSyncPayload,
} from './selective-sync.js';
export {
  SelectiveSyncPgStore,
  signAccountLinkProofEd25519,
  signAccountLinkProofHmac,
} from './selective-sync-pg.js';
export {
  type ActiveScreenShareSession,
  createLiveKitServerPort,
  type IssuedMediaToken,
  type LiveKitDeploymentMode,
  type LiveKitEndpointConfig,
  type LiveKitRoomServerPort,
  PROPOSED_SPATIAL_AUDIO_DEFAULTS,
  type ProposedSpatialAudioDefaults,
  resolveLiveKitEndpoint,
  type SpatialAudioRangeMode,
  SpatialMediaController,
  type SpatialSubscriptionState,
} from './spatial-media-controller.js';
export {
  attachOfficeCollaborationHandlers,
  type ChatScope,
  type CommittedChatMessage,
  type NotificationKind,
  type ScopedNotificationRecord,
  VirtualOfficeCollaborationService,
} from './virtual-office-collaboration.js';
export {
  type MoveValidationResult,
  OFFICE_TEMPLATES,
  type OfficeInviteRecord,
  type OfficeMemberRecord,
  type OfficeMemberRole,
  type OfficeParticipantPosition,
  type OfficePresenceState,
  type OfficeRoomSnapshot,
  type OfficeTemplateId,
  type OfficeTemplateSpec,
  type OfficeTemplateZone,
  type RunningVirtualOfficeServer,
  startVirtualOfficeRealtimeServer,
  VirtualOfficeAuthority,
} from './virtual-office-gateway.js';

export function describeApiRuntime() {
  const env = parseServerEnv(process.env);
  return {
    mode: env.DEPLOYMENT_MODE,
    schemas: DATABASE_SCHEMAS,
  };
}

export function validateProblem(raw: unknown): Problem {
  return ProblemSchema.parse(raw);
}
