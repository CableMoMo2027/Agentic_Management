import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  attachOfficeCollaborationHandlers,
  type CommittedChatMessage,
  ProblemException,
  type RunningVirtualOfficeServer,
  startVirtualOfficeRealtimeServer,
  VirtualOfficeAuthority,
  VirtualOfficeCollaborationService,
} from '../../apps/api/dist/index.js';
import { connectOfficeMultiplayerClient } from '../../apps/web/src/index.js';

function waitForEvent<T>(
  emitter: { once: (ev: string, fn: (arg: T) => void) => void },
  event: string,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${event}`)), timeoutMs);
    emitter.once(event, (arg: T) => {
      clearTimeout(timer);
      resolve(arg);
    });
  });
}

describe('P07-02: Room/DM chat scoping, reconnect sync, live membership revocation & DND', () => {
  let authority: VirtualOfficeAuthority;
  let collaboration: VirtualOfficeCollaborationService;
  let server: RunningVirtualOfficeServer;

  const TOKENS: Record<string, string> = {
    'tok-host': 'user-host',
    'tok-alice': 'user-alice',
    'tok-bob': 'user-bob',
  };

  beforeAll(async () => {
    authority = new VirtualOfficeAuthority();
    collaboration = new VirtualOfficeCollaborationService(authority);
    server = await startVirtualOfficeRealtimeServer({
      authority,
      verifySessionToken(token) {
        const userId = TOKENS[token];
        return userId ? { userId } : null;
      },
    });
    attachOfficeCollaborationHandlers({ io: server.io, authority, collaboration });
  });

  afterAll(async () => {
    await server.close();
  });

  it('scopes room chat & DMs strictly, reconciles committed messages on reconnect, and blocks unauthorized readers', async () => {
    authority.createOffice({
      officeId: 'office-chat-1',
      templateId: 'studio-open-v1',
      hostUserId: 'user-host',
      hostDisplayName: 'Host',
    });
    const inv = authority.createInvite({
      officeId: 'office-chat-1',
      actorUserId: 'user-host',
      maxUses: 5,
    });
    authority.redeemInvite({
      officeId: 'office-chat-1',
      inviteCode: inv.code,
      userId: 'user-alice',
      displayName: 'Alice',
    });
    authority.redeemInvite({
      officeId: 'office-chat-1',
      inviteCode: inv.code,
      userId: 'user-bob',
      displayName: 'Bob',
    });

    const hostClient = connectOfficeMultiplayerClient({
      serverUrl: server.url,
      officeId: 'office-chat-1',
      token: 'tok-host',
    });
    const aliceClient = connectOfficeMultiplayerClient({
      serverUrl: server.url,
      officeId: 'office-chat-1',
      token: 'tok-alice',
    });
    const bobClient = connectOfficeMultiplayerClient({
      serverUrl: server.url,
      officeId: 'office-chat-1',
      token: 'tok-bob',
    });

    const bobReceived: CommittedChatMessage[] = [];
    bobClient.socket.on('office:chat_message', (msg: CommittedChatMessage) => {
      bobReceived.push(msg);
    });

    try {
      await Promise.all([
        waitForEvent(hostClient.socket, 'office:snapshot'),
        waitForEvent(aliceClient.socket, 'office:snapshot'),
        waitForEvent(bobClient.socket, 'office:snapshot'),
      ]);

      // 1. Room message reaches all office members and is committed
      const roomBroadcastPromise = waitForEvent<CommittedChatMessage>(
        aliceClient.socket,
        'office:chat_message',
      );
      const roomAck = await new Promise<{ ok: boolean; message?: CommittedChatMessage }>((res) => {
        hostClient.socket.emit('office:chat_send', { scope: 'room', body: 'Hello team!' }, res);
      });
      expect(roomAck.ok).toBe(true);
      expect(roomAck.message?.committed).toBe(true);
      const aliceGotRoom = await roomBroadcastPromise;
      expect(aliceGotRoom.body).toBe('Hello team!');

      // 2. DM from Host -> Alice reaches Alice, NEVER reaches Bob (third-party office member)
      const dmOnAlicePromise = waitForEvent<CommittedChatMessage>(
        aliceClient.socket,
        'office:chat_message',
      );
      const dmAck = await new Promise<{ ok: boolean; message?: CommittedChatMessage }>((res) => {
        hostClient.socket.emit(
          'office:chat_send',
          { scope: 'dm', recipientUserId: 'user-alice', body: 'Private review note' },
          res,
        );
      });
      expect(dmAck.ok).toBe(true);
      const dmMsg = await dmOnAlicePromise;
      expect(dmMsg.scope).toBe('dm');
      expect(dmMsg.body).toBe('Private review note');

      // Give socket loop a brief tick to verify Bob never received the Host<->Alice DM
      await new Promise((r) => setTimeout(r, 50));
      expect(bobReceived.some((m) => m.id === dmMsg.id)).toBe(false);

      // Direct read by Bob is denied with DM_RECIPIENT_SCOPE_DENIED
      expect(() =>
        collaboration.readMessageById('office-chat-1', 'user-bob', dmMsg.id),
      ).toThrowError(ProblemException);

      // Reconnect sync for Bob returns only the room message, NOT the Host<->Alice DM
      const bobSync = await new Promise<{ ok: boolean; messages: CommittedChatMessage[] }>(
        (res) => {
          bobClient.socket.emit('office:chat_sync', { afterSeq: 0 }, res);
        },
      );
      expect(bobSync.ok).toBe(true);
      expect(bobSync.messages.map((m) => m.body)).toEqual(['Hello team!']);

      // Reconnect sync for Alice returns BOTH the room message and her DM
      const aliceSync = await new Promise<{ ok: boolean; messages: CommittedChatMessage[] }>(
        (res) => {
          aliceClient.socket.emit('office:chat_sync', { afterSeq: 0 }, res);
        },
      );
      expect(aliceSync.ok).toBe(true);
      expect(aliceSync.messages.map((m) => m.body)).toEqual(['Hello team!', 'Private review note']);
    } finally {
      hostClient.disconnect();
      aliceClient.disconnect();
      bobClient.disconnect();
    }
  });

  it('disconnects revoked member immediately (P07-01 MINOR-2), denies subsequent reads, enforces DND safety & P07-01 MINOR-1 NaN guard', async () => {
    authority.createOffice({
      officeId: 'office-chat-2',
      templateId: 'hybrid-team-v1',
      hostUserId: 'user-host',
      hostDisplayName: 'Host',
    });
    const inv = authority.createInvite({
      officeId: 'office-chat-2',
      actorUserId: 'user-host',
    });
    authority.redeemInvite({
      officeId: 'office-chat-2',
      inviteCode: inv.code,
      userId: 'user-alice',
      displayName: 'Alice',
    });

    // P07-01 MINOR-1: NaN / Infinity movement coordinates rejected
    expect(
      authority.validateAndApplyMove({
        officeId: 'office-chat-2',
        userId: 'user-host',
        targetTileX: Number.NaN,
        targetTileY: Number.POSITIVE_INFINITY,
      }),
    ).toEqual({ accepted: false, code: 'OUT_OF_BOUNDS' });

    // Single presence authority: Host sets DND -> suppresses realtime notification, NEVER auto-approves
    authority.setMemberPresence('office-chat-2', 'user-host', 'dnd');
    expect(authority.getMemberPresence('office-chat-2', 'user-host')).toBe('dnd');

    const approvalNotif = collaboration.enqueueNotification({
      officeId: 'office-chat-2',
      recipientUserId: 'user-host',
      kind: 'approval_required',
      title: 'Delivery approval required',
      body: 'Task #42 requires explicit human approval',
    });
    expect(approvalNotif.suppressedByDnd).toBe(true);
    expect(approvalNotif.deliveredRealtime).toBe(false);
    expect(approvalNotif.autoApproved).toBe(false);
    expect(approvalNotif.requiresExplicitHumanApproval).toBe(true);
    expect(collaboration.listNotifications('office-chat-2', 'user-host')).toHaveLength(1);

    // Live socket revocation immediately disconnects Alice and blocks future reads/writes
    const aliceClient = connectOfficeMultiplayerClient({
      serverUrl: server.url,
      officeId: 'office-chat-2',
      token: 'tok-alice',
    });

    try {
      await waitForEvent(aliceClient.socket, 'office:snapshot');
      const revokedEventPromise = waitForEvent<{ officeId: string; userId: string }>(
        aliceClient.socket,
        'office:revoked',
      );
      const disconnectPromise = waitForEvent<string>(aliceClient.socket, 'disconnect');

      authority.revokeMember('office-chat-2', 'user-host', 'user-alice');

      const revokedPayload = await revokedEventPromise;
      expect(revokedPayload.userId).toBe('user-alice');
      await disconnectPromise;

      expect(() =>
        collaboration.listCommittedMessagesSince('office-chat-2', 'user-alice'),
      ).toThrowError(ProblemException);
      expect(() =>
        collaboration.sendMessage({
          officeId: 'office-chat-2',
          scope: 'room',
          senderUserId: 'user-alice',
          body: 'Should be blocked',
        }),
      ).toThrowError(ProblemException);
    } finally {
      aliceClient.disconnect();
    }
  });
});
