import { randomUUID } from 'node:crypto';
import { ProblemException } from './problem.js';
import type { VirtualOfficeAuthority } from './virtual-office-gateway.js';

export type ConsultationMode = 'text' | 'voice';

export type SpeechProviderKind = 'local_stt_tts' | 'authorized_external_speech';

export interface SpeechProviderConsent {
  readonly consented: boolean;
  readonly provider: SpeechProviderKind;
  readonly localOnly: boolean;
}

export interface AgentConsultationSession {
  readonly sessionId: string;
  readonly officeId: string;
  readonly zoneId: string;
  readonly agentId: string;
  readonly invitedByUserId: string;
  readonly mode: ConsultationMode;
  readonly visibleParticipantBadge: string;
  readonly passiveListening: false;
  /** Office invite NEVER grants project/workspace/task execution rights (`SEC-11`). */
  readonly grantsProjectTaskAccess: false;
  readonly speechProvider: SpeechProviderKind | null;
  readonly startedAt: string;
  active: boolean;
  returnedToWorkspace: boolean;
  activeReplyAbortController: AbortController | null;
  publishingAudioTrack: boolean;
}

export interface ConsultationUtteranceResult {
  readonly sessionId: string;
  readonly agentId: string;
  readonly replyText: string;
  readonly abortedByBargeIn: boolean;
  readonly bargeInAbortMs: number | null;
  readonly speechProviderUsed: SpeechProviderKind | null;
}

/**
 * On-demand Human–AI consultation controller (`P07-04`, `AC-10`, `SEC-11`).
 *
 * - Explicit invite required; zero passive listening (`403 AI_NOT_INVITED_NO_PASSIVE_LISTENING`).
 * - Prevents agent duplication across rooms (`409 AGENT_ALREADY_IN_CONSULTATION`).
 * - Enforces explicit speech provider consent (no unauthorized external speech processing).
 * - Supports immediate AI Voice Barge-In (`AbortController` abort + track stop on `speech_started`).
 * - Separates office invitation from project task authorization (`403 SEPARATE_PROJECT_GRANT_REQUIRED`).
 * - Immediately revokes & stops interaction when dismissed or when the inviting member is revoked.
 */
export class HumanAiConsultationController {
  private readonly authority: VirtualOfficeAuthority;
  private readonly sessions = new Map<string, AgentConsultationSession>();
  private readonly activeSessionByAgent = new Map<string, string>();
  private readonly unsubscribeRevoke: () => void;

  constructor(authority: VirtualOfficeAuthority) {
    this.authority = authority;
    this.unsubscribeRevoke = this.authority.onMemberRevoked((officeId, revokedUserId) => {
      for (const session of this.sessions.values()) {
        if (
          session.active &&
          session.officeId === officeId &&
          session.invitedByUserId === revokedUserId
        ) {
          this.revokeOrLeave(session.sessionId, 'inviter_membership_revoked');
        }
      }
    });
  }

  dispose(): void {
    this.unsubscribeRevoke();
    for (const session of this.sessions.values()) {
      if (session.active) {
        this.revokeOrLeave(session.sessionId, 'controller_disposed');
      }
    }
  }

  inviteAgent(input: {
    readonly officeId: string;
    readonly zoneId: string;
    readonly agentId: string;
    readonly invitedByUserId: string;
    readonly mode: ConsultationMode;
    readonly speechConsent?: SpeechProviderConsent;
  }): AgentConsultationSession {
    if (!this.authority.isAuthorizedMember(input.officeId, input.invitedByUserId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:ai-invite-unauthorized',
        title: `User '${input.invitedByUserId}' is not an authorized member of office '${input.officeId}'`,
        status: 403,
        category: 'security',
        code: 'OFFICE_MEMBER_REQUIRED',
        retriable: false,
      });
    }

    // Never duplicate an agent into two rooms simultaneously
    if (this.activeSessionByAgent.has(input.agentId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:agent-already-in-consultation',
        title: `Agent '${input.agentId}' is already participating in an active consultation`,
        status: 409,
        category: 'permanent',
        code: 'AGENT_ALREADY_IN_CONSULTATION',
        retriable: false,
      });
    }

    let speechProvider: SpeechProviderKind | null = null;
    if (input.mode === 'voice') {
      if (!input.speechConsent?.consented) {
        throw new ProblemException({
          type: 'urn:agentic:problem:speech-consent-required',
          title: 'Explicit user consent is required before enabling AI speech processing',
          status: 403,
          category: 'security',
          code: 'SPEECH_CONSENT_REQUIRED',
          retriable: false,
        });
      }
      if (
        input.speechConsent.localOnly &&
        input.speechConsent.provider === 'authorized_external_speech'
      ) {
        throw new ProblemException({
          type: 'urn:agentic:problem:unauthorized-speech-provider',
          title: 'External speech processing is forbidden under localOnly policy',
          status: 403,
          category: 'security',
          code: 'UNAUTHORIZED_SPEECH_PROVIDER',
          retriable: false,
        });
      }
      speechProvider = input.speechConsent.provider;
    }

    const sessionId = `consult-${randomUUID().slice(0, 8)}`;
    const session: AgentConsultationSession = {
      sessionId,
      officeId: input.officeId,
      zoneId: input.zoneId,
      agentId: input.agentId,
      invitedByUserId: input.invitedByUserId,
      mode: input.mode,
      visibleParticipantBadge: `[AI · INVITED · ${input.agentId}]`,
      passiveListening: false,
      grantsProjectTaskAccess: false,
      speechProvider,
      startedAt: new Date().toISOString(),
      active: true,
      returnedToWorkspace: false,
      activeReplyAbortController: null,
      publishingAudioTrack: false,
    };

    this.sessions.set(sessionId, session);
    this.activeSessionByAgent.set(input.agentId, sessionId);
    return session;
  }

  /**
   * Sends a scoped human utterance to an explicitly invited agent (`AC-10` / `SEC-11`).
   * Rejects uninvited agents (zero passive listening) and rejects private cross-project context leaks.
   */
  async sendUtterance(input: {
    readonly officeId: string;
    readonly zoneId: string;
    readonly agentId: string;
    readonly speakerUserId: string;
    readonly message: string;
    readonly attachedPrivateWorkspaceId?: string;
    readonly simulateStreamingMs?: number;
  }): Promise<ConsultationUtteranceResult> {
    if (!this.authority.isAuthorizedMember(input.officeId, input.speakerUserId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:ai-speaker-unauthorized',
        title: `User '${input.speakerUserId}' is not an authorized member of office '${input.officeId}'`,
        status: 403,
        category: 'security',
        code: 'OFFICE_MEMBER_REQUIRED',
        retriable: false,
      });
    }

    const activeId = this.activeSessionByAgent.get(input.agentId);
    const session = activeId ? this.sessions.get(activeId) : undefined;
    if (
      !session?.active ||
      session.officeId !== input.officeId ||
      session.zoneId !== input.zoneId
    ) {
      throw new ProblemException({
        type: 'urn:agentic:problem:no-passive-listening',
        title: `Agent '${input.agentId}' is not explicitly invited to zone '${input.zoneId}' (no passive listening)`,
        status: 403,
        category: 'security',
        code: 'AI_NOT_INVITED_NO_PASSIVE_LISTENING',
        retriable: false,
      });
    }

    // Prevent private engineering workspace context leakage into public/shared office consultations
    if (input.attachedPrivateWorkspaceId) {
      throw new ProblemException({
        type: 'urn:agentic:problem:private-context-leak',
        title:
          'Private engineering workspace context cannot be attached to an office consultation without separate project grant',
        status: 403,
        category: 'security',
        code: 'PRIVATE_CONTEXT_LEAK_DENIED',
        retriable: false,
      });
    }

    const abortController = new AbortController();
    session.activeReplyAbortController = abortController;
    session.publishingAudioTrack = session.mode === 'voice';

    const streamMs = input.simulateStreamingMs ?? 10;
    let abortedByBargeIn = false;
    let bargeInAbortMs: number | null = null;
    const bargeStartRef = { ms: 0 };

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        resolve();
      }, streamMs);

      abortController.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          abortedByBargeIn = true;
          bargeInAbortMs =
            bargeStartRef.ms > 0
              ? Math.round((performance.now() - bargeStartRef.ms) * 100) / 100
              : 0;
          resolve();
        },
        { once: true },
      );
    });

    session.activeReplyAbortController = null;
    session.publishingAudioTrack = false;

    return {
      sessionId: session.sessionId,
      agentId: session.agentId,
      replyText: abortedByBargeIn
        ? '[Interrupted by user speech barge-in]'
        : `Scoped office reply (${session.agentId}): acknowledged "${input.message.slice(0, 80)}"`,
      abortedByBargeIn,
      bargeInAbortMs,
      speechProviderUsed: session.speechProvider,
    };
  }

  /**
   * AI Voice Barge-In (`VIRTUAL_OFFICE.md`): immediately aborts active LLM/TTS stream via
   * `AbortController` and stops publishing the AI audio track (<150ms target).
   */
  triggerVoiceBargeIn(sessionId: string): {
    readonly aborted: boolean;
    readonly abortLatencyMs: number;
    readonly audioTrackStopped: boolean;
  } {
    const startMs = performance.now();
    const session = this.sessions.get(sessionId);
    if (!session?.active || !session.activeReplyAbortController) {
      return { aborted: false, abortLatencyMs: 0, audioTrackStopped: true };
    }
    session.activeReplyAbortController.abort('VAD_SPEECH_STARTED');
    session.publishingAudioTrack = false;
    const abortLatencyMs = Math.round((performance.now() - startMs) * 100) / 100;
    return {
      aborted: true,
      abortLatencyMs,
      audioTrackStopped: !session.publishingAudioTrack,
    };
  }

  /**
   * Enforces that inviting an agent into an office NEVER grants project task execution authority.
   * Requires a separate explicit `projectTaskGrantId` (`SEC-11`).
   */
  assertSeparateProjectTaskGrant(input: {
    readonly sessionId: string;
    readonly projectTaskGrantId: string | null | undefined;
  }): void {
    const session = this.sessions.get(input.sessionId);
    if (!session?.active) {
      throw new ProblemException({
        type: 'urn:agentic:problem:ai-session-revoked',
        title: 'Consultation session is not active',
        status: 403,
        category: 'security',
        code: 'AI_SESSION_REVOKED',
        retriable: false,
      });
    }
    if (!input.projectTaskGrantId || input.projectTaskGrantId.trim().length < 8) {
      throw new ProblemException({
        type: 'urn:agentic:problem:separate-project-grant-required',
        title:
          'Office AI invitation does not grant workspace/task access; separate project grant required',
        status: 403,
        category: 'security',
        code: 'SEPARATE_PROJECT_GRANT_REQUIRED',
        retriable: false,
      });
    }
  }

  revokeOrLeave(sessionId: string, _reason = 'explicit_dismiss'): AgentConsultationSession | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (session.activeReplyAbortController) {
      session.activeReplyAbortController.abort('SESSION_REVOKED');
      session.activeReplyAbortController = null;
    }
    session.publishingAudioTrack = false;
    session.active = false;
    session.returnedToWorkspace = true;
    if (this.activeSessionByAgent.get(session.agentId) === sessionId) {
      this.activeSessionByAgent.delete(session.agentId);
    }
    return session;
  }

  getSession(sessionId: string): AgentConsultationSession | null {
    return this.sessions.get(sessionId) ?? null;
  }
}
