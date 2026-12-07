import { randomUUID } from 'node:crypto';
import type { Server as SocketIoServer } from 'socket.io';
import { ProblemException } from './problem.js';
import type { OfficePresenceState, VirtualOfficeAuthority } from './virtual-office-gateway.js';

export type ChatScope = 'room' | 'dm';

export interface CommittedChatMessage {
  readonly id: string;
  readonly officeId: string;
  readonly scope: ChatScope;
  readonly senderUserId: string;
  readonly recipientUserId: string | null;
  readonly body: string;
  readonly messageSeq: number;
  readonly committed: true;
  readonly createdAt: string;
}

export type NotificationKind = 'chat_mention' | 'task_update' | 'approval_required' | 'system';

export interface ScopedNotificationRecord {
  readonly id: string;
  readonly officeId: string;
  readonly recipientUserId: string;
  readonly kind: NotificationKind;
  readonly title: string;
  readonly body: string;
  readonly suppressedByDnd: boolean;
  readonly deliveredRealtime: boolean;
  /** DND NEVER auto-approves any action or approval request (`P07-02`). */
  readonly autoApproved: false;
  readonly requiresExplicitHumanApproval: boolean;
  readonly createdAt: string;
}

/**
 * Room & Direct Message chat, scoped notification inbox, and DND behavior (`P07-02`).
 *
 * Delegates ALL membership and presence authority to the single `VirtualOfficeAuthority`
 * instance (never duplicates presence state).
 */
export class VirtualOfficeCollaborationService {
  private readonly authority: VirtualOfficeAuthority;
  private readonly messagesByOffice = new Map<string, CommittedChatMessage[]>();
  private readonly notificationsByUser = new Map<string, ScopedNotificationRecord[]>();
  private nextMessageSeq = 0;

  constructor(authority: VirtualOfficeAuthority) {
    this.authority = authority;
  }

  sendMessage(input: {
    readonly officeId: string;
    readonly scope: ChatScope;
    readonly senderUserId: string;
    readonly recipientUserId?: string;
    readonly body: string;
  }): CommittedChatMessage {
    if (!this.authority.isAuthorizedMember(input.officeId, input.senderUserId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:collab-access-denied',
        title: `User '${input.senderUserId}' is not an active member of office '${input.officeId}'`,
        status: 403,
        category: 'security',
        code: 'COLLAB_ACCESS_DENIED',
        retriable: false,
      });
    }

    const trimmedBody = input.body.trim();
    if (trimmedBody.length === 0 || trimmedBody.length > 4000) {
      throw new ProblemException({
        type: 'urn:agentic:problem:invalid-chat-message',
        title: 'Chat message body must be between 1 and 4000 characters',
        status: 400,
        category: 'permanent',
        code: 'INVALID_CHAT_MESSAGE',
        retriable: false,
      });
    }

    let recipientUserId: string | null = null;
    if (input.scope === 'dm') {
      if (!input.recipientUserId) {
        throw new ProblemException({
          type: 'urn:agentic:problem:dm-recipient-required',
          title: 'Direct message requires recipientUserId',
          status: 400,
          category: 'permanent',
          code: 'DM_RECIPIENT_REQUIRED',
          retriable: false,
        });
      }
      if (!this.authority.isAuthorizedMember(input.officeId, input.recipientUserId)) {
        throw new ProblemException({
          type: 'urn:agentic:problem:dm-recipient-denied',
          title: `Recipient '${input.recipientUserId}' is not an active member of office '${input.officeId}'`,
          status: 403,
          category: 'security',
          code: 'DM_RECIPIENT_SCOPE_DENIED',
          retriable: false,
        });
      }
      recipientUserId = input.recipientUserId;
    }

    this.nextMessageSeq += 1;
    const record: CommittedChatMessage = {
      id: `msg-${randomUUID().slice(0, 8)}`,
      officeId: input.officeId,
      scope: input.scope,
      senderUserId: input.senderUserId,
      recipientUserId,
      body: trimmedBody,
      messageSeq: this.nextMessageSeq,
      committed: true,
      createdAt: new Date().toISOString(),
    };

    const list = this.messagesByOffice.get(input.officeId) ?? [];
    list.push(record);
    this.messagesByOffice.set(input.officeId, list);
    return record;
  }

  /**
   * Reconnect reconciliation: returns only committed messages authorized for `actorUserId`
   * strictly enforcing office membership and DM sender/recipient scope.
   */
  listCommittedMessagesSince(
    officeId: string,
    actorUserId: string,
    afterSeq = 0,
  ): readonly CommittedChatMessage[] {
    if (!this.authority.isAuthorizedMember(officeId, actorUserId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:collab-access-denied',
        title: `User '${actorUserId}' cannot read messages in office '${officeId}'`,
        status: 403,
        category: 'security',
        code: 'COLLAB_ACCESS_DENIED',
        retriable: false,
      });
    }

    const list = this.messagesByOffice.get(officeId) ?? [];
    return list.filter((msg) => {
      if (!msg.committed || msg.messageSeq <= afterSeq) return false;
      if (msg.scope === 'room') return true;
      return msg.senderUserId === actorUserId || msg.recipientUserId === actorUserId;
    });
  }

  /**
   * Reads a single message by ID with strict recipient scope enforcement (rejects third parties on DMs).
   */
  readMessageById(officeId: string, actorUserId: string, messageId: string): CommittedChatMessage {
    if (!this.authority.isAuthorizedMember(officeId, actorUserId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:collab-access-denied',
        title: `User '${actorUserId}' cannot access office '${officeId}'`,
        status: 403,
        category: 'security',
        code: 'COLLAB_ACCESS_DENIED',
        retriable: false,
      });
    }
    const found = (this.messagesByOffice.get(officeId) ?? []).find((m) => m.id === messageId);
    if (!found) {
      throw new ProblemException({
        type: 'urn:agentic:problem:message-not-found',
        title: `Message '${messageId}' not found`,
        status: 404,
        category: 'permanent',
        code: 'MESSAGE_NOT_FOUND',
        retriable: false,
      });
    }
    if (
      found.scope === 'dm' &&
      found.senderUserId !== actorUserId &&
      found.recipientUserId !== actorUserId
    ) {
      throw new ProblemException({
        type: 'urn:agentic:problem:dm-scope-denied',
        title: 'Unauthorized recipient cannot read direct message',
        status: 403,
        category: 'security',
        code: 'DM_RECIPIENT_SCOPE_DENIED',
        retriable: false,
      });
    }
    return found;
  }

  /**
   * Enqueues a scoped inbox notification, reading DND state from the single `VirtualOfficeAuthority`.
   * DND suppresses realtime push notifications while NEVER auto-approving any action.
   */
  enqueueNotification(input: {
    readonly officeId: string;
    readonly recipientUserId: string;
    readonly kind: NotificationKind;
    readonly title: string;
    readonly body: string;
  }): ScopedNotificationRecord {
    if (!this.authority.isAuthorizedMember(input.officeId, input.recipientUserId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:notification-scope-denied',
        title: `Recipient '${input.recipientUserId}' is not an active member of office '${input.officeId}'`,
        status: 403,
        category: 'security',
        code: 'COLLAB_ACCESS_DENIED',
        retriable: false,
      });
    }

    // Read presence strictly from single authoritative VirtualOfficeAuthority (no duplicate presence store)
    const presence = this.authority.getMemberPresence(input.officeId, input.recipientUserId);
    const suppressedByDnd = presence === 'dnd';

    const record: ScopedNotificationRecord = {
      id: `notif-${randomUUID().slice(0, 8)}`,
      officeId: input.officeId,
      recipientUserId: input.recipientUserId,
      kind: input.kind,
      title: input.title,
      body: input.body,
      suppressedByDnd,
      deliveredRealtime: !suppressedByDnd && presence !== 'offline',
      autoApproved: false,
      requiresExplicitHumanApproval: input.kind === 'approval_required',
      createdAt: new Date().toISOString(),
    };

    const key = `${input.officeId}:${input.recipientUserId}`;
    const inbox = this.notificationsByUser.get(key) ?? [];
    inbox.push(record);
    this.notificationsByUser.set(key, inbox);
    return record;
  }

  listNotifications(officeId: string, actorUserId: string): readonly ScopedNotificationRecord[] {
    if (!this.authority.isAuthorizedMember(officeId, actorUserId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:notification-scope-denied',
        title: `User '${actorUserId}' cannot read notifications in office '${officeId}'`,
        status: 403,
        category: 'security',
        code: 'COLLAB_ACCESS_DENIED',
        retriable: false,
      });
    }
    return [...(this.notificationsByUser.get(`${officeId}:${actorUserId}`) ?? [])];
  }
}

/**
 * Attaches scoped Room/DM chat, reconnect sync, presence/DND, and notification handlers
 * to an existing `SocketIoServer` (`P07-02`).
 */
export function attachOfficeCollaborationHandlers(options: {
  readonly io: SocketIoServer;
  readonly authority: VirtualOfficeAuthority;
  readonly collaboration: VirtualOfficeCollaborationService;
}): void {
  const { io, authority, collaboration } = options;

  io.on('connection', (socket) => {
    const userId = String(socket.data.userId);
    const officeId = String(socket.data.officeId);

    socket.on(
      'office:chat_send',
      (
        payload: {
          readonly scope: ChatScope;
          readonly recipientUserId?: string;
          readonly body: string;
        },
        ack?: (
          res:
            | { readonly ok: true; readonly message: CommittedChatMessage }
            | { readonly ok: false; readonly code: string },
        ) => void,
      ) => {
        try {
          const committed = collaboration.sendMessage({
            officeId,
            scope: payload.scope,
            senderUserId: userId,
            ...(payload.recipientUserId ? { recipientUserId: payload.recipientUserId } : {}),
            body: payload.body,
          });
          if (ack) ack({ ok: true, message: committed });

          // Emit ONLY after commit, strictly scoped to room or DM sender+recipient
          if (committed.scope === 'room') {
            io.to(officeId).emit('office:chat_message', committed);
          } else if (committed.recipientUserId) {
            io.to(`user:${officeId}:${committed.senderUserId}`)
              .to(`user:${officeId}:${committed.recipientUserId}`)
              .emit('office:chat_message', committed);
          }
        } catch (err) {
          const code =
            err instanceof ProblemException
              ? ((err.getResponse() as { code?: string }).code ?? 'COLLAB_ERROR')
              : 'COLLAB_ERROR';
          if (ack) ack({ ok: false, code });
        }
      },
    );

    socket.on(
      'office:chat_sync',
      (
        payload: { readonly afterSeq?: number },
        ack?: (
          res:
            | { readonly ok: true; readonly messages: readonly CommittedChatMessage[] }
            | { readonly ok: false; readonly code: string },
        ) => void,
      ) => {
        try {
          const messages = collaboration.listCommittedMessagesSince(
            officeId,
            userId,
            payload?.afterSeq ?? 0,
          );
          if (ack) ack({ ok: true, messages });
        } catch (err) {
          const code =
            err instanceof ProblemException
              ? ((err.getResponse() as { code?: string }).code ?? 'COLLAB_ERROR')
              : 'COLLAB_ERROR';
          if (ack) ack({ ok: false, code });
        }
      },
    );

    socket.on(
      'office:set_presence',
      (
        payload: { readonly presence?: unknown },
        ack?: (res: { readonly ok: boolean; readonly presence?: OfficePresenceState }) => void,
      ) => {
        const raw = payload?.presence;
        if (raw !== 'online' && raw !== 'away' && raw !== 'dnd' && raw !== 'offline') {
          if (ack) ack({ ok: false });
          return;
        }
        try {
          const updated = authority.setMemberPresence(officeId, userId, raw);
          if (ack) ack({ ok: true, presence: updated.presence });
          io.to(officeId).emit('office:presence_updated', {
            officeId,
            userId,
            presence: updated.presence,
          });
        } catch {
          if (ack) ack({ ok: false });
        }
      },
    );
  });
}
