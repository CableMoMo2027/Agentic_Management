import type { Logger } from '@agentic-management/observability';
import { Body, Controller, HttpCode, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import { API_LOGGER_TOKEN, type AuthenticatedFastifyRequest, JwtAuthGuard } from '../auth.js';
import { ProblemException } from '../problem.js';
import type {
  ActiveScreenShareSession,
  IssuedMediaToken,
  SpatialAudioRangeMode,
  SpatialMediaController,
  SpatialSubscriptionState,
} from '../spatial-media-controller.js';
import type { VirtualOfficeAuthority } from '../virtual-office-gateway.js';
import {
  assertStrictObject,
  OFFICE_AUTHORITY_TOKEN,
  parseBooleanField,
  parseBoundedStringField,
  parsePosIntField,
  requirePrincipal,
  SPATIAL_MEDIA_TOKEN,
} from './http-utils.js';

const MEDIA_TOKEN_KEYS = new Set<string>([
  'allowScreenShare',
  'screenShareConsentGranted',
  'ttlSeconds',
]);
const AUDIO_TRACK_KEYS = new Set<string>(['trackSid']);
const SCREEN_SHARE_START_KEYS = new Set<string>(['trackSid', 'consentGranted']);
const RECONCILE_KEYS = new Set<string>(['rangeMode']);

@Controller('v1/offices')
@UseGuards(JwtAuthGuard)
export class SpatialMediaHttpController {
  constructor(
    @Inject(OFFICE_AUTHORITY_TOKEN) private readonly authority: VirtualOfficeAuthority,
    @Inject(SPATIAL_MEDIA_TOKEN) private readonly media: SpatialMediaController | null,
    @Inject(API_LOGGER_TOKEN) private readonly logger: Logger,
  ) {}

  private requireMediaController(): SpatialMediaController {
    if (!this.media) {
      throw new ProblemException({
        type: 'urn:agentic:problem:media-unconfigured',
        title: 'Spatial media (LiveKit) is not configured on this server instance',
        status: 503,
        category: 'transient',
        code: 'SPATIAL_MEDIA_UNCONFIGURED',
        retriable: false,
      });
    }
    return this.media;
  }

  @Post(':officeId/media/token')
  @HttpCode(201)
  async issueMediaToken(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Body() rawBody: unknown,
  ): Promise<IssuedMediaToken> {
    const actor = requirePrincipal(req);
    const media = this.requireMediaController();
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    const body =
      rawBody === undefined || rawBody === null
        ? {}
        : assertStrictObject(
            rawBody,
            MEDIA_TOKEN_KEYS,
            'MEDIA_TOKEN_VALIDATION_FAILED',
            'Invalid media token request payload',
          );

    const allowScreenShare =
      body.allowScreenShare !== undefined
        ? parseBooleanField(
            body.allowScreenShare,
            'allowScreenShare',
            'MEDIA_TOKEN_VALIDATION_FAILED',
          )
        : false;
    const screenShareConsentGranted =
      body.screenShareConsentGranted !== undefined
        ? parseBooleanField(
            body.screenShareConsentGranted,
            'screenShareConsentGranted',
            'MEDIA_TOKEN_VALIDATION_FAILED',
          )
        : false;
    let ttlSeconds: number | undefined;
    if (body.ttlSeconds !== undefined) {
      ttlSeconds = parsePosIntField(body.ttlSeconds, 'ttlSeconds', 'MEDIA_TOKEN_VALIDATION_FAILED');
      if (ttlSeconds < 30 || ttlSeconds > 3600) {
        throw new ProblemException({
          type: 'urn:agentic:problem:validation-error',
          title: 'Field ttlSeconds must be between 30 and 3600',
          status: 400,
          category: 'permanent',
          code: 'MEDIA_TOKEN_VALIDATION_FAILED',
          retriable: false,
        });
      }
    }

    const issued = await media.issueScopedMediaToken({
      officeId: parsedOfficeId,
      userId: actor.principalId,
      allowScreenShare,
      screenShareConsentGranted,
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    });

    this.logger.info(
      {
        event: 'media.token_issued',
        officeId: parsedOfficeId,
        roomName: issued.roomName,
        mode: issued.mode,
        canPublishScreenShare: issued.canPublishScreenShare,
      },
      'Issued scoped spatial media token',
    );
    return issued;
  }

  @Post(':officeId/media/audio-track')
  @HttpCode(200)
  registerAudioTrack(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Body() rawBody: unknown,
  ): { officeId: string; userId: string; trackSid: string } {
    const actor = requirePrincipal(req);
    const media = this.requireMediaController();
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    const body = assertStrictObject(
      rawBody,
      AUDIO_TRACK_KEYS,
      'MEDIA_TRACK_VALIDATION_FAILED',
      'Invalid audio track registration payload',
    );
    const trackSid = parseBoundedStringField(
      body.trackSid,
      'trackSid',
      1,
      128,
      'MEDIA_TRACK_VALIDATION_FAILED',
    );

    media.registerAudioTrack(parsedOfficeId, actor.principalId, trackSid);
    return {
      officeId: parsedOfficeId,
      userId: actor.principalId,
      trackSid,
    };
  }

  @Post(':officeId/media/screen-share/start')
  @HttpCode(201)
  startScreenShare(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Body() rawBody: unknown,
  ): ActiveScreenShareSession {
    const actor = requirePrincipal(req);
    const media = this.requireMediaController();
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    const body = assertStrictObject(
      rawBody,
      SCREEN_SHARE_START_KEYS,
      'SCREEN_SHARE_VALIDATION_FAILED',
      'Invalid screen share start payload',
    );
    const trackSid = parseBoundedStringField(
      body.trackSid,
      'trackSid',
      1,
      128,
      'SCREEN_SHARE_VALIDATION_FAILED',
    );
    const consentGranted = parseBooleanField(
      body.consentGranted,
      'consentGranted',
      'SCREEN_SHARE_VALIDATION_FAILED',
    );

    return media.startScreenShare({
      officeId: parsedOfficeId,
      userId: actor.principalId,
      trackSid,
      consentGranted,
    });
  }

  @Post(':officeId/media/screen-share/stop')
  @HttpCode(200)
  async stopScreenShare(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
  ): Promise<{ officeId: string; stopped: boolean }> {
    const actor = requirePrincipal(req);
    const media = this.requireMediaController();
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    if (!this.authority.isAuthorizedMember(parsedOfficeId, actor.principalId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:media-unauthorized',
        title: 'Active office membership is required to stop screen share',
        status: 403,
        category: 'security',
        code: 'MEDIA_ACCESS_DENIED',
        retriable: false,
      });
    }
    const stopped = await media.stopScreenShare(parsedOfficeId, actor.principalId);
    return { officeId: parsedOfficeId, stopped };
  }

  @Post(':officeId/media/reconcile')
  @HttpCode(200)
  async reconcileSpatialSubscriptions(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Body() rawBody: unknown,
  ): Promise<{ items: readonly SpatialSubscriptionState[] }> {
    const actor = requirePrincipal(req);
    const media = this.requireMediaController();
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );

    if (!this.authority.isAuthorizedMember(parsedOfficeId, actor.principalId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:media-unauthorized',
        title: 'Active office membership is required to reconcile spatial media subscriptions',
        status: 403,
        category: 'security',
        code: 'MEDIA_ACCESS_DENIED',
        retriable: false,
      });
    }

    const body =
      rawBody === undefined || rawBody === null
        ? {}
        : assertStrictObject(
            rawBody,
            RECONCILE_KEYS,
            'MEDIA_RECONCILE_VALIDATION_FAILED',
            'Invalid spatial media reconciliation payload',
          );

    const rangeMode = body.rangeMode;
    if (
      rangeMode !== undefined &&
      rangeMode !== 'whisper' &&
      rangeMode !== 'normal' &&
      rangeMode !== 'shout'
    ) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: "Field 'rangeMode' must be 'whisper', 'normal', or 'shout'",
        status: 400,
        category: 'permanent',
        code: 'MEDIA_RECONCILE_VALIDATION_FAILED',
        retriable: false,
      });
    }

    const items = await media.reconcileSpatialSubscriptions(parsedOfficeId, {
      ...(rangeMode ? { rangeMode: rangeMode as SpatialAudioRangeMode } : {}),
    });
    return { items };
  }
}
