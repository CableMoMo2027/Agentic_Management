import type { Logger } from '@agentic-management/observability';
import { Body, Controller, HttpCode, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import { API_LOGGER_TOKEN, type AuthenticatedFastifyRequest, JwtAuthGuard } from '../auth.js';
import type {
  AgentConsultationSession,
  ConsultationMode,
  ConsultationUtteranceResult,
  HumanAiConsultationController,
  SpeechProviderConsent,
  SpeechProviderKind,
} from '../human-ai-consultation.js';
import { ProblemException } from '../problem.js';
import type { VirtualOfficeAuthority } from '../virtual-office-gateway.js';
import {
  assertStrictObject,
  CONSULTATION_CONTROLLER_TOKEN,
  OFFICE_AUTHORITY_TOKEN,
  parseBooleanField,
  parseBoundedStringField,
  requirePrincipal,
} from './http-utils.js';

export interface ConsultationSessionView {
  readonly sessionId: string;
  readonly officeId: string;
  readonly zoneId: string;
  readonly agentId: string;
  readonly invitedByUserId: string;
  readonly mode: ConsultationMode;
  readonly visibleParticipantBadge: string;
  readonly passiveListening: false;
  readonly grantsProjectTaskAccess: false;
  readonly speechProvider: SpeechProviderKind | null;
  readonly startedAt: string;
  readonly active: boolean;
  readonly returnedToWorkspace: boolean;
  readonly publishingAudioTrack: boolean;
}

const INVITE_AGENT_KEYS = new Set<string>(['zoneId', 'agentId', 'mode', 'speechConsent']);
const SPEECH_CONSENT_KEYS = new Set<string>(['consented', 'provider', 'localOnly']);
const UTTERANCE_KEYS = new Set<string>([
  'zoneId',
  'agentId',
  'message',
  'attachedPrivateWorkspaceId',
]);

function serializeSession(session: AgentConsultationSession): ConsultationSessionView {
  return {
    sessionId: session.sessionId,
    officeId: session.officeId,
    zoneId: session.zoneId,
    agentId: session.agentId,
    invitedByUserId: session.invitedByUserId,
    mode: session.mode,
    visibleParticipantBadge: session.visibleParticipantBadge,
    passiveListening: session.passiveListening,
    grantsProjectTaskAccess: session.grantsProjectTaskAccess,
    speechProvider: session.speechProvider,
    startedAt: session.startedAt,
    active: session.active,
    returnedToWorkspace: session.returnedToWorkspace,
    publishingAudioTrack: session.publishingAudioTrack,
  };
}

@Controller('v1/offices')
@UseGuards(JwtAuthGuard)
export class ConsultationHttpController {
  constructor(
    @Inject(OFFICE_AUTHORITY_TOKEN) private readonly authority: VirtualOfficeAuthority,
    @Inject(CONSULTATION_CONTROLLER_TOKEN)
    private readonly consultation: HumanAiConsultationController,
    @Inject(API_LOGGER_TOKEN) private readonly logger: Logger,
  ) {}

  @Post(':officeId/consultations/invite')
  @HttpCode(201)
  inviteAgent(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Body() rawBody: unknown,
  ): ConsultationSessionView {
    const actor = requirePrincipal(req);
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    const body = assertStrictObject(
      rawBody,
      INVITE_AGENT_KEYS,
      'CONSULTATION_VALIDATION_FAILED',
      'Invalid AI consultation invite payload',
    );

    const zoneId = parseBoundedStringField(
      body.zoneId,
      'zoneId',
      1,
      128,
      'CONSULTATION_VALIDATION_FAILED',
    );
    const agentId = parseBoundedStringField(
      body.agentId,
      'agentId',
      1,
      128,
      'CONSULTATION_VALIDATION_FAILED',
    );
    const mode = body.mode;
    if (mode !== 'text' && mode !== 'voice') {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: "Field 'mode' must be 'text' or 'voice'",
        status: 400,
        category: 'permanent',
        code: 'CONSULTATION_VALIDATION_FAILED',
        retriable: false,
      });
    }

    let speechConsent: SpeechProviderConsent | undefined;
    if (body.speechConsent !== undefined) {
      const consentObj = assertStrictObject(
        body.speechConsent,
        SPEECH_CONSENT_KEYS,
        'CONSULTATION_VALIDATION_FAILED',
        'Invalid speechConsent payload',
      );
      const consented = parseBooleanField(
        consentObj.consented,
        'speechConsent.consented',
        'CONSULTATION_VALIDATION_FAILED',
      );
      const localOnly = parseBooleanField(
        consentObj.localOnly,
        'speechConsent.localOnly',
        'CONSULTATION_VALIDATION_FAILED',
      );
      const provider = consentObj.provider;
      if (provider !== 'local_stt_tts' && provider !== 'authorized_external_speech') {
        throw new ProblemException({
          type: 'urn:agentic:problem:validation-error',
          title:
            "Field 'speechConsent.provider' must be 'local_stt_tts' or 'authorized_external_speech'",
          status: 400,
          category: 'permanent',
          code: 'CONSULTATION_VALIDATION_FAILED',
          retriable: false,
        });
      }
      speechConsent = { consented, provider, localOnly };
    }

    const session = this.consultation.inviteAgent({
      officeId: parsedOfficeId,
      zoneId,
      agentId,
      invitedByUserId: actor.principalId,
      mode,
      ...(speechConsent ? { speechConsent } : {}),
    });

    this.logger.info(
      {
        event: 'consultation.invited',
        sessionId: session.sessionId,
        officeId: session.officeId,
        agentId: session.agentId,
        mode: session.mode,
      },
      'Agent invited to virtual office consultation',
    );
    return serializeSession(session);
  }

  @Post(':officeId/consultations/utterance')
  @HttpCode(200)
  async sendUtterance(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Body() rawBody: unknown,
  ): Promise<ConsultationUtteranceResult> {
    const actor = requirePrincipal(req);
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    const body = assertStrictObject(
      rawBody,
      UTTERANCE_KEYS,
      'CONSULTATION_VALIDATION_FAILED',
      'Invalid consultation utterance payload',
    );

    const zoneId = parseBoundedStringField(
      body.zoneId,
      'zoneId',
      1,
      128,
      'CONSULTATION_VALIDATION_FAILED',
    );
    const agentId = parseBoundedStringField(
      body.agentId,
      'agentId',
      1,
      128,
      'CONSULTATION_VALIDATION_FAILED',
    );
    const message = parseBoundedStringField(
      body.message,
      'message',
      1,
      4000,
      'CONSULTATION_VALIDATION_FAILED',
    );
    const attachedPrivateWorkspaceId =
      body.attachedPrivateWorkspaceId !== undefined
        ? parseBoundedStringField(
            body.attachedPrivateWorkspaceId,
            'attachedPrivateWorkspaceId',
            1,
            128,
            'CONSULTATION_VALIDATION_FAILED',
          )
        : undefined;

    return this.consultation.sendUtterance({
      officeId: parsedOfficeId,
      zoneId,
      agentId,
      speakerUserId: actor.principalId,
      message,
      ...(attachedPrivateWorkspaceId ? { attachedPrivateWorkspaceId } : {}),
    });
  }

  @Post(':officeId/consultations/:sessionId/barge-in')
  @HttpCode(200)
  triggerBargeIn(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Param('sessionId') sessionId: string,
  ): {
    readonly aborted: boolean;
    readonly abortLatencyMs: number;
    readonly audioTrackStopped: boolean;
  } {
    const actor = requirePrincipal(req);
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    const parsedSessionId = parseBoundedStringField(
      sessionId,
      'sessionId',
      1,
      128,
      'INVALID_SESSION_ID',
    );

    if (!this.authority.isAuthorizedMember(parsedOfficeId, actor.principalId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:ai-barge-in-unauthorized',
        title: 'Active office membership is required to trigger AI voice barge-in',
        status: 403,
        category: 'security',
        code: 'OFFICE_MEMBER_REQUIRED',
        retriable: false,
      });
    }

    const session = this.consultation.getSession(parsedSessionId);
    if (!session || session.officeId !== parsedOfficeId) {
      throw new ProblemException({
        type: 'urn:agentic:problem:consultation-not-found',
        title: 'Consultation session not found in this office',
        status: 404,
        category: 'permanent',
        code: 'CONSULTATION_NOT_FOUND',
        retriable: false,
      });
    }

    return this.consultation.triggerVoiceBargeIn(parsedSessionId);
  }

  @Post(':officeId/consultations/:sessionId/dismiss')
  @HttpCode(200)
  dismissAgent(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Param('sessionId') sessionId: string,
  ): ConsultationSessionView {
    const actor = requirePrincipal(req);
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    const parsedSessionId = parseBoundedStringField(
      sessionId,
      'sessionId',
      1,
      128,
      'INVALID_SESSION_ID',
    );

    if (!this.authority.isAuthorizedMember(parsedOfficeId, actor.principalId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:ai-dismiss-unauthorized',
        title: 'Active office membership is required to dismiss an AI agent',
        status: 403,
        category: 'security',
        code: 'OFFICE_MEMBER_REQUIRED',
        retriable: false,
      });
    }

    const existing = this.consultation.getSession(parsedSessionId);
    if (!existing || existing.officeId !== parsedOfficeId) {
      throw new ProblemException({
        type: 'urn:agentic:problem:consultation-not-found',
        title: 'Consultation session not found in this office',
        status: 404,
        category: 'permanent',
        code: 'CONSULTATION_NOT_FOUND',
        retriable: false,
      });
    }

    const closed = this.consultation.revokeOrLeave(parsedSessionId, 'explicit_dismiss');
    if (!closed) {
      throw new ProblemException({
        type: 'urn:agentic:problem:consultation-not-found',
        title: 'Consultation session not found',
        status: 404,
        category: 'permanent',
        code: 'CONSULTATION_NOT_FOUND',
        retriable: false,
      });
    }

    return serializeSession(closed);
  }
}
