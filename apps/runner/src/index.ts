import { parseServerEnv } from '@agentic-management/config';
import { TaskStateSchema } from '@agentic-management/contracts';
import { DATABASE_SCHEMAS } from '@agentic-management/database';

export {
  type AgentRunResult,
  type AgentToolLoopOptions,
  runAgentToolLoop,
  type ToolAuditEntry,
} from './agent-tool-loop.js';
export {
  type AdapterAuthConfig,
  type AdapterAuthTier,
  type AdapterCapabilities,
  type AdapterExecutionResult,
  type AdapterFactoryOptions,
  type AdapterPolicyGuards,
  type AdapterRunHandle,
  type AdapterRunState,
  type AdapterStartInput,
  assertAdapterPolicyCompliant,
  buildScrubbedAdapterEnv,
  type CodingAdapterId,
  type CodingAgentAdapter,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createGeminiCliAdapter,
  createHeadlessCliAdapter,
  createOpenCodeAdapter,
  type HeadlessCliAdapterSpec,
  type NormalizedAdapterEvent,
  probeAllFourCodingAdapters,
} from './coding-adapters.js';
export {
  beginSideEffectCommand,
  computeDeliveryActionDigest,
  confirmTaskStopped,
  type DeliveryRecord,
  decideHumanApproval,
  deliverReviewedTask,
  type HumanApprovalRecord,
  type IndependentReviewRecord,
  loadAndVerifyCheckpoint,
  markCommandUncertain,
  type QaEvidenceRecord,
  reconcileSideEffectCommand,
  recordQaEvidence,
  requestHumanApproval,
  requestTaskCancellation,
  type SideEffectCommandRecord,
  sha256Hex,
  submitIndependentReview,
  submitTaskRevision,
  type TaskRevisionRecord,
  transitionTaskToImplementing,
  type VerifiedCheckpointRecord,
  writeArtifactAtomically,
  writeVerifiedCheckpoint,
} from './delivery-workflow.js';
export {
  type DeviceGrantPayload,
  type DeviceKeyPair,
  generateDeviceKeyPair,
  type RegisteredDevice,
  registerDevice,
  revokeDevice,
  signDeviceGrant,
  verifyDeviceGrant,
} from './device-trust.js';
export {
  assertDockerRuntimeReady,
  type DockerSandboxOptions,
  type DockerSandboxResult,
  runInDockerSandbox,
  type SandboxProfile,
} from './docker-sandbox.js';
export {
  createDurableTask,
  getDurableCheckpoint,
  getDurableCommand,
  listDurableTasks,
  type PersistedCheckpoint,
  persistRunCheckpoint,
  submitDurableCommand,
} from './durable-store.js';
export {
  type EgressGatewayOptions,
  isForbiddenIp,
  type RunningEgressGateway,
  startControlledEgressGateway,
  validateEgressTarget,
} from './egress-gateway.js';
export { RunnerProblemError } from './errors.js';
export {
  type CircuitBreakerConfig,
  type CircuitState,
  type CoordinatedRetryOptions,
  executeWithCoordinatedRetry,
  HostSleepGuard,
  type HostSleepGuardConfig,
  ScopedCircuitBreaker,
  verifyContainerAbsent,
} from './fault-resilience.js';
export {
  createScopedWorktree,
  HARDENED_GIT_FLAGS,
  type HardenedGitResult,
  inspectAndValidateWorktreeDiff,
  removeScopedWorktree,
  runHardenedGit,
  type ScopedWorktree,
} from './git-worktree.js';
export { acquireOrRenewLease, type RunnerLease, transferLease } from './lease-manager.js';
export {
  assertNoCycleInDag,
  assertValidResumeTarget,
  assertValidTaskTransition,
  isTaskTransitionAllowed,
  type LifecycleContractSpec,
  type LifecycleTransitionSpec,
  loadLifecycleContract,
} from './lifecycle-invariants.js';
export {
  getScopedWorktreeDiff,
  listScopedWorktreeTree,
  readScopedWorktreeFile,
  type ScopedFileDocument,
  type ScopedFileSaveResult,
  type ScopedTreeEntry,
  type ScopedWorktreeDiffResponse,
  saveScopedWorktreeFile,
} from './local-editor-api.js';
export {
  type LocalRunnerServerOptions,
  type RunningLocalRunnerServer,
  startLocalRunnerServer,
} from './local-http.js';
export {
  getTaskQualityReport,
  type OpenScopedPtyOptions,
  type PtyInteractiveGrant,
  type PtySessionState,
  type PtyTransportMode,
  type ScopedPtyOutputSnapshot,
  type ScopedPtySessionInfo,
  ScopedPtySessionManager,
  type TaskQualityReport,
} from './local-pty-session.js';
export {
  buildSafePromptContext,
  correctMemoryEntry,
  type DiscoveryItem,
  evaluateSkillToolRequest,
  FocusedDiscoverySession,
  listActiveMemory,
  type MemoryProvenance,
  type MemoryRecord,
  type MemoryScope,
  type MemoryTrustTier,
  type ModelRouteCandidate,
  type ModelRouteDecision,
  type ScopedSkillManifest,
  type SkillTrustLevel,
  selectModelRoute,
  softDeleteMemoryEntry,
  writeMemoryEntry,
} from './memory-skills-discovery.js';
export {
  assertProviderAuthorized,
  createDeterministicFixtureProvider,
  createOpenAiCompatibleProvider,
  type DeterministicFixtureStep,
  type ModelAdapter,
  type ModelEvidenceKind,
  type ModelTurnInput,
  type ModelTurnOutput,
  type OpenAiCompatibleProviderOptions,
  type ProviderAuthorizationPolicy,
} from './model-adapter.js';
export {
  type AgentRoleDefinition,
  type AgentRoleName,
  acceptTaskPlan,
  cascadeUpstreamTerminalFailure,
  computeResourceAdmission,
  detectWorktreeFileConflicts,
  enqueuePlannedTask,
  pauseTask,
  type RegisteredProjectAgent,
  type ResourceAdmissionDecision,
  type ResourceSnapshot,
  registerProjectAgent,
  registerTaskDependency,
  requestTaskRepair,
  resumeTask,
  type ScopedAgentMessage,
  SIX_AGENT_ROLES,
  scheduleReadyTasks,
  sendScopedAgentMessage,
  startTaskDiscovery,
  type WorktreeFileConflict,
} from './orchestration.js';
export {
  authorizeToolInvocation,
  resolveScopedPath,
  sanitizeToolOutput,
  type ToolAuthorizationRequest,
} from './policy-broker.js';
export {
  assertExplicitHumanApprovalForExternalAction,
  type BoundedProjectDeliveryOptions,
  type BoundedProjectDeliveryResult,
  executeBoundedProjectDelivery,
  type IndependentReviewCallbackInput,
  type IndependentReviewCallbackResult,
} from './project-delivery.js';
export {
  type AdapterCertificationInput,
  type AdapterCertificationRecord,
  certifyProviderAndAdapterPolicyMatrix,
  type PolicyCertificationReport,
  REQUIRED_CODING_ADAPTERS,
  REQUIRED_NATIVE_PROVIDERS,
} from './provider-adapter-certification.js';
export {
  type CostPolicyGuard,
  createNativeProviderClient,
  type DiscoveredProviderModel,
  type NativeProviderClient,
  type NativeProviderKind,
  NativeProviderRouter,
  type NormalizedProviderTurnResult,
  type ProviderBenchmarkEntry,
  type ProviderEndpointConfig,
  type ProviderFailureAction,
  type ProviderModelCapabilities,
  type RouteSelectionDecision,
  type RouteSelectionRequest,
  redactProviderSecrets,
  type UsageStatus,
} from './provider-matrix.js';
export {
  type AllowedRemoteCommandKind,
  decryptRelayE2eeFrame,
  deriveRelayE2eeSessionKey,
  type E2eeEncryptedFrame,
  encryptRelayE2eeFrame,
  evaluateOfflineProjectPolicy,
  generateRelayX25519KeyPair,
  type OfflineWorkPolicyDecision,
  OutboundRemoteRelayController,
  type PairedRelaySession,
  type RelayJournalEntry,
  type RemoteRelayCommandEnvelope,
  type X25519KeyPair,
} from './remote-relay.js';
export {
  OutboundRemoteRelayClient,
  RemoteRelayPgPersistence,
} from './remote-relay-transport.js';

export function describeRunnerRuntime() {
  const env = parseServerEnv(process.env);
  return {
    runtime: `node-${process.version}`,
    mode: env.DEPLOYMENT_MODE,
    schemas: DATABASE_SCHEMAS,
    initialState: TaskStateSchema.parse('draft'),
  };
}
