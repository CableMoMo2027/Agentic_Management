import { randomUUID } from 'node:crypto';
import type { Logger } from '@agentic-management/observability';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { API_LOGGER_TOKEN, type AuthenticatedFastifyRequest, JwtAuthGuard } from '../auth.js';
import { ProblemException } from '../problem.js';
import type {
  CommittedChatMessage,
  NotificationKind,
  ScopedNotificationRecord,
  VirtualOfficeCollaborationService,
} from '../virtual-office-collaboration.js';
import {
  type MoveValidationResult,
  OFFICE_TEMPLATES,
  type OfficeInviteRecord,
  type OfficeParticipantPosition,
  type OfficePresenceState,
  type OfficeRoomSnapshot,
  type OfficeTemplateId,
  type OfficeTemplateSpec,
  type VirtualOfficeAuthority,
} from '../virtual-office-gateway.js';
import {
  assertStrictObject,
  OFFICE_AUTHORITY_TOKEN,
  OFFICE_COLLAB_TOKEN,
  parseBoundedStringField,
  parsePaginationLimit,
  parsePosIntField,
  requireIdempotencyKey,
  requirePrincipal,
} from './http-utils.js';

const CREATE_OFFICE_KEYS = new Set<string>([
  'officeId',
  'templateId',
  'displayName',
  'avatarPresetId',
]);
const CREATE_INVITE_KEYS = new Set<string>(['allowedRole', 'maxUses', 'ttlMs']);
const JOIN_OFFICE_KEYS = new Set<string>(['invitationProof', 'displayName', 'avatarPresetId']);
const PRESENCE_KEYS = new Set<string>(['presence']);
const MOVE_KEYS = new Set<string>(['tileX', 'tileY']);
const SEND_MESSAGE_KEYS = new Set<string>(['body', 'roomId', 'recipientId']);
const ENQUEUE_NOTIFICATION_KEYS = new Set<string>(['recipientUserId', 'kind', 'title', 'body']);

const NOTIFICATION_KINDS = new Set<NotificationKind>([
  'chat_mention',
  'task_update',
  'approval_required',
  'system',
]);

@Controller('v1')
@UseGuards(JwtAuthGuard)
export class VirtualOfficeController {
  private readonly readNotifications = new Set<string>();
  private readonly knownOfficesByUser = new Map<string, Set<string>>();

  constructor(
    @Inject(OFFICE_AUTHORITY_TOKEN) private readonly authority: VirtualOfficeAuthority,
    @Inject(OFFICE_COLLAB_TOKEN) private readonly collaboration: VirtualOfficeCollaborationService,
    @Inject(API_LOGGER_TOKEN) private readonly logger: Logger,
  ) {}

  private trackUserOffice(userId: string, officeId: string): void {
    const existing = this.knownOfficesByUser.get(userId) ?? new Set<string>();
    existing.add(officeId);
    this.knownOfficesByUser.set(userId, existing);
  }

  @Get('offices/templates')
  listTemplates(@Req() req: AuthenticatedFastifyRequest): { items: OfficeTemplateSpec[] } {
    requirePrincipal(req);
    return {
      items: Object.values(OFFICE_TEMPLATES),
    };
  }

  @Post('offices')
  @HttpCode(201)
  createOffice(
    @Req() req: AuthenticatedFastifyRequest,
    @Body() rawBody: unknown,
  ): OfficeRoomSnapshot {
    const actor = requirePrincipal(req);
    const body = assertStrictObject(
      rawBody,
      CREATE_OFFICE_KEYS,
      'OFFICE_VALIDATION_FAILED',
      'Invalid office creation payload',
    );

    const templateId = body.templateId;
    if (templateId !== 'studio-open-v1' && templateId !== 'hybrid-team-v1') {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: "Field 'templateId' must be a valid office template",
        status: 400,
        category: 'permanent',
        code: 'INVALID_OFFICE_TEMPLATE',
        retriable: false,
      });
    }

    const displayName = parseBoundedStringField(
      body.displayName,
      'displayName',
      1,
      128,
      'OFFICE_VALIDATION_FAILED',
    );

    const officeId =
      body.officeId !== undefined
        ? parseBoundedStringField(body.officeId, 'officeId', 1, 128, 'OFFICE_VALIDATION_FAILED')
        : undefined;
    const avatarPresetId =
      body.avatarPresetId !== undefined
        ? parseBoundedStringField(
            body.avatarPresetId,
            'avatarPresetId',
            1,
            64,
            'OFFICE_VALIDATION_FAILED',
          )
        : undefined;

    const snapshot = this.authority.createOffice({
      ...(officeId ? { officeId } : {}),
      templateId: templateId as OfficeTemplateId,
      hostUserId: actor.principalId,
      hostDisplayName: displayName,
      ...(avatarPresetId ? { hostAvatarPresetId: avatarPresetId } : {}),
    });

    this.trackUserOffice(actor.principalId, snapshot.officeId);
    this.logger.info(
      { event: 'office.created', officeId: snapshot.officeId, templateId: snapshot.templateId },
      'Virtual office created',
    );
    return snapshot;
  }

  @Post('offices/:officeId/invites')
  @HttpCode(201)
  createInvite(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Body() rawBody: unknown,
  ): OfficeInviteRecord {
    const actor = requirePrincipal(req);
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
            CREATE_INVITE_KEYS,
            'OFFICE_INVITE_VALIDATION_FAILED',
            'Invalid office invite payload',
          );

    const allowedRole = body.allowedRole;
    if (allowedRole !== undefined && allowedRole !== 'member' && allowedRole !== 'guest') {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: "Field 'allowedRole' must be 'member' or 'guest'",
        status: 400,
        category: 'permanent',
        code: 'OFFICE_INVITE_VALIDATION_FAILED',
        retriable: false,
      });
    }

    const maxUses =
      body.maxUses !== undefined
        ? parsePosIntField(body.maxUses, 'maxUses', 'OFFICE_INVITE_VALIDATION_FAILED')
        : undefined;
    const ttlMs =
      body.ttlMs !== undefined
        ? parsePosIntField(body.ttlMs, 'ttlMs', 'OFFICE_INVITE_VALIDATION_FAILED')
        : undefined;

    return this.authority.createInvite({
      officeId: parsedOfficeId,
      actorUserId: actor.principalId,
      ...(allowedRole ? { allowedRole } : {}),
      ...(maxUses !== undefined ? { maxUses } : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
    });
  }

  @Post('offices/:officeId/join')
  @HttpCode(202)
  joinOffice(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
  ): { membershipId: string; officeId: string; status: 'admitted' } {
    const actor = requirePrincipal(req);
    requireIdempotencyKey(rawIdempotencyKey);
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    const body = assertStrictObject(
      rawBody,
      JOIN_OFFICE_KEYS,
      'OFFICE_JOIN_VALIDATION_FAILED',
      'Invalid join office payload',
    );

    const invitationProof = parseBoundedStringField(
      body.invitationProof,
      'invitationProof',
      1,
      512,
      'OFFICE_JOIN_VALIDATION_FAILED',
    );
    const displayName =
      body.displayName !== undefined
        ? parseBoundedStringField(
            body.displayName,
            'displayName',
            1,
            128,
            'OFFICE_JOIN_VALIDATION_FAILED',
          )
        : 'Office Member';
    const avatarPresetId =
      body.avatarPresetId !== undefined
        ? parseBoundedStringField(
            body.avatarPresetId,
            'avatarPresetId',
            1,
            64,
            'OFFICE_JOIN_VALIDATION_FAILED',
          )
        : undefined;

    this.authority.redeemInvite({
      officeId: parsedOfficeId,
      inviteCode: invitationProof,
      userId: actor.principalId,
      displayName,
      ...(avatarPresetId ? { avatarPresetId } : {}),
    });

    this.trackUserOffice(actor.principalId, parsedOfficeId);
    return {
      membershipId: randomUUID(),
      officeId: parsedOfficeId,
      status: 'admitted',
    };
  }

  @Get('offices/:officeId/snapshot')
  officeSnapshot(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
  ): OfficeRoomSnapshot & {
    readonly revision: number;
    readonly rooms: readonly { readonly id: string; readonly name: string }[];
  } {
    const actor = requirePrincipal(req);
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );

    if (!this.authority.isAuthorizedMember(parsedOfficeId, actor.principalId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:not-office-member',
        title: 'Admitted office membership is required to read office snapshot',
        status: 403,
        category: 'security',
        code: 'OFFICE_MEMBER_REQUIRED',
        retriable: false,
      });
    }

    const snap = this.authority.getSnapshot(parsedOfficeId);
    const template = OFFICE_TEMPLATES[snap.templateId];
    return {
      ...snap,
      revision: snap.sequenceNumber,
      rooms: template.zones.map((z) => ({ id: z.id, name: z.name })),
    };
  }

  @Post('offices/:officeId/members/:userId/revoke')
  @HttpCode(200)
  revokeMember(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Param('userId') targetUserId: string,
  ): { officeId: string; userId: string; revoked: true } {
    const actor = requirePrincipal(req);
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    const parsedTarget = parseBoundedStringField(targetUserId, 'userId', 1, 128, 'INVALID_USER_ID');

    this.authority.revokeMember(parsedOfficeId, actor.principalId, parsedTarget);
    return {
      officeId: parsedOfficeId,
      userId: parsedTarget,
      revoked: true,
    };
  }

  @Post('offices/:officeId/presence')
  @HttpCode(200)
  updatePresence(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Body() rawBody: unknown,
  ): OfficeParticipantPosition {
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
      PRESENCE_KEYS,
      'PRESENCE_VALIDATION_FAILED',
      'Invalid presence payload',
    );

    const presence = body.presence;
    if (
      presence !== 'online' &&
      presence !== 'away' &&
      presence !== 'dnd' &&
      presence !== 'offline'
    ) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: "Field 'presence' must be 'online', 'away', 'dnd', or 'offline'",
        status: 400,
        category: 'permanent',
        code: 'PRESENCE_VALIDATION_FAILED',
        retriable: false,
      });
    }

    return this.authority.setMemberPresence(
      parsedOfficeId,
      actor.principalId,
      presence as OfficePresenceState,
    );
  }

  @Post('offices/:officeId/move')
  @HttpCode(200)
  moveParticipant(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Body() rawBody: unknown,
  ): MoveValidationResult {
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
      MOVE_KEYS,
      'MOVE_VALIDATION_FAILED',
      'Invalid movement payload',
    );

    if (
      typeof body.tileX !== 'number' ||
      typeof body.tileY !== 'number' ||
      !Number.isFinite(body.tileX) ||
      !Number.isFinite(body.tileY)
    ) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: 'Fields tileX and tileY must be finite numbers',
        status: 400,
        category: 'permanent',
        code: 'MOVE_VALIDATION_FAILED',
        retriable: false,
      });
    }

    if (!this.authority.isAuthorizedMember(parsedOfficeId, actor.principalId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:not-office-member',
        title: 'Active office membership is required to move avatar',
        status: 403,
        category: 'security',
        code: 'OFFICE_MEMBER_REQUIRED',
        retriable: false,
      });
    }

    return this.authority.validateAndApplyMove({
      officeId: parsedOfficeId,
      userId: actor.principalId,
      targetTileX: body.tileX,
      targetTileY: body.tileY,
    });
  }

  @Get('offices/:officeId/messages')
  listOfficeMessages(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Query('roomId') roomId?: string,
    @Query('peerId') peerId?: string,
    @Query('afterSeq') rawAfterSeq?: string,
    @Query('limit') rawLimit?: string,
  ): { items: CommittedChatMessage[]; nextCursor: string | null } {
    const actor = requirePrincipal(req);
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );

    if (roomId && peerId) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: 'Query parameters roomId and peerId are mutually exclusive',
        status: 400,
        category: 'permanent',
        code: 'CONFLICTING_MESSAGE_FILTER',
        retriable: false,
      });
    }

    const limit = parsePaginationLimit(rawLimit);
    let afterSeq = 0;
    if (rawAfterSeq !== undefined && rawAfterSeq !== '') {
      if (!/^\d+$/.test(rawAfterSeq)) {
        throw new ProblemException({
          type: 'urn:agentic:problem:validation-error',
          title: 'Query parameter afterSeq must be a non-negative integer',
          status: 400,
          category: 'permanent',
          code: 'INVALID_AFTER_SEQ',
          retriable: false,
        });
      }
      afterSeq = Number.parseInt(rawAfterSeq, 10);
    }

    const committed = this.collaboration.listCommittedMessagesSince(
      parsedOfficeId,
      actor.principalId,
      afterSeq,
    );

    const filtered = committed.filter((msg) => {
      if (roomId) {
        return msg.scope === 'room';
      }
      if (peerId) {
        return (
          msg.scope === 'dm' &&
          ((msg.senderUserId === actor.principalId && msg.recipientUserId === peerId) ||
            (msg.senderUserId === peerId && msg.recipientUserId === actor.principalId))
        );
      }
      return true;
    });

    return {
      items: filtered.slice(0, limit),
      nextCursor: null,
    };
  }

  @Post('offices/:officeId/messages')
  @HttpCode(201)
  sendMessage(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
  ): { id: string; message: CommittedChatMessage } {
    const actor = requirePrincipal(req);
    requireIdempotencyKey(rawIdempotencyKey);
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    const body = assertStrictObject(
      rawBody,
      SEND_MESSAGE_KEYS,
      'MESSAGE_VALIDATION_FAILED',
      'Invalid message payload',
    );

    const hasRoom = body.roomId !== undefined;
    const hasRecipient = body.recipientId !== undefined;
    if (hasRoom === hasRecipient) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: 'Provide exactly one of roomId or recipientId',
        status: 400,
        category: 'permanent',
        code: 'INVALID_MESSAGE_TARGET',
        retriable: false,
      });
    }

    const text = parseBoundedStringField(body.body, 'body', 1, 4000, 'MESSAGE_VALIDATION_FAILED');
    const recipientUserId = hasRecipient
      ? parseBoundedStringField(
          body.recipientId,
          'recipientId',
          1,
          128,
          'MESSAGE_VALIDATION_FAILED',
        )
      : undefined;

    if (hasRoom) {
      parseBoundedStringField(body.roomId, 'roomId', 1, 128, 'MESSAGE_VALIDATION_FAILED');
    }

    const committed = this.collaboration.sendMessage({
      officeId: parsedOfficeId,
      scope: hasRecipient ? 'dm' : 'room',
      senderUserId: actor.principalId,
      ...(recipientUserId ? { recipientUserId } : {}),
      body: text,
    });

    return {
      id: committed.id,
      message: committed,
    };
  }

  @Post('offices/:officeId/notifications')
  @HttpCode(201)
  enqueueNotification(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('officeId') officeId: string,
    @Body() rawBody: unknown,
  ): ScopedNotificationRecord {
    const actor = requirePrincipal(req);
    const parsedOfficeId = parseBoundedStringField(
      officeId,
      'officeId',
      1,
      128,
      'INVALID_OFFICE_ID',
    );
    if (!this.authority.isAuthorizedMember(parsedOfficeId, actor.principalId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:not-office-member',
        title: 'Active office membership is required to enqueue notifications',
        status: 403,
        category: 'security',
        code: 'COLLAB_ACCESS_DENIED',
        retriable: false,
      });
    }

    const body = assertStrictObject(
      rawBody,
      ENQUEUE_NOTIFICATION_KEYS,
      'NOTIFICATION_VALIDATION_FAILED',
      'Invalid notification payload',
    );
    const recipientUserId = parseBoundedStringField(
      body.recipientUserId,
      'recipientUserId',
      1,
      128,
      'NOTIFICATION_VALIDATION_FAILED',
    );
    const kind = body.kind;
    if (typeof kind !== 'string' || !NOTIFICATION_KINDS.has(kind as NotificationKind)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: 'Invalid notification kind',
        status: 400,
        category: 'permanent',
        code: 'NOTIFICATION_VALIDATION_FAILED',
        retriable: false,
      });
    }
    const title = parseBoundedStringField(
      body.title,
      'title',
      1,
      256,
      'NOTIFICATION_VALIDATION_FAILED',
    );
    const messageBody = parseBoundedStringField(
      body.body,
      'body',
      1,
      512,
      'NOTIFICATION_VALIDATION_FAILED',
    );

    const record = this.collaboration.enqueueNotification({
      officeId: parsedOfficeId,
      recipientUserId,
      kind: kind as NotificationKind,
      title,
      body: messageBody,
    });
    this.trackUserOffice(recipientUserId, parsedOfficeId);
    return record;
  }

  @Get('notifications')
  listNotifications(
    @Req() req: AuthenticatedFastifyRequest,
    @Query('officeId') officeId?: string,
    @Query('limit') rawLimit?: string,
  ): {
    items: Array<ScopedNotificationRecord & { readonly summary: string; readonly read: boolean }>;
    nextCursor: string | null;
  } {
    const actor = requirePrincipal(req);
    const limit = parsePaginationLimit(rawLimit);

    let records: ScopedNotificationRecord[] = [];
    if (officeId) {
      records = [...this.collaboration.listNotifications(officeId, actor.principalId)];
    } else {
      const offices = this.knownOfficesByUser.get(actor.principalId);
      if (offices) {
        for (const oid of offices) {
          if (this.authority.isAuthorizedMember(oid, actor.principalId)) {
            records.push(...this.collaboration.listNotifications(oid, actor.principalId));
          }
        }
      }
    }

    return {
      items: records.slice(0, limit).map((rec) => ({
        ...rec,
        summary: rec.body,
        read: this.readNotifications.has(`${actor.principalId}:${rec.id}`),
      })),
      nextCursor: null,
    };
  }

  @Post('notifications/:notificationId/read')
  @HttpCode(200)
  markNotificationRead(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('notificationId') notificationId: string,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
  ): { id: string; kind: NotificationKind; summary: string; read: true } {
    const actor = requirePrincipal(req);
    requireIdempotencyKey(rawIdempotencyKey);
    const parsedId = parseBoundedStringField(
      notificationId,
      'notificationId',
      1,
      128,
      'INVALID_NOTIFICATION_ID',
    );

    const offices = this.knownOfficesByUser.get(actor.principalId);
    let found: ScopedNotificationRecord | undefined;
    if (offices) {
      for (const oid of offices) {
        if (!this.authority.isAuthorizedMember(oid, actor.principalId)) {
          continue;
        }
        const hit = this.collaboration
          .listNotifications(oid, actor.principalId)
          .find((item) => item.id === parsedId);
        if (hit) {
          found = hit;
          break;
        }
      }
    }

    if (!found) {
      throw new ProblemException({
        type: 'urn:agentic:problem:notification-not-found',
        title: 'Notification not found for current recipient',
        status: 404,
        category: 'permanent',
        code: 'NOTIFICATION_NOT_FOUND',
        retriable: false,
      });
    }

    this.readNotifications.add(`${actor.principalId}:${found.id}`);
    return {
      id: found.id,
      kind: found.kind,
      summary: found.body,
      read: true,
    };
  }
}
