import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ProblemException,
  type RunningVirtualOfficeServer,
  startVirtualOfficeRealtimeServer,
  VirtualOfficeAuthority,
} from '../../apps/api/dist/index.js';
import {
  connectOfficeMultiplayerClient,
  OfficeFrameStateStore,
  useWorkspaceEditorStore,
} from '../../apps/web/src/index.js';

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

describe('P07-01: Virtual Office invitation, authoritative Socket.IO multiplayer & reconnect snapshot', () => {
  let authority: VirtualOfficeAuthority;
  let server: RunningVirtualOfficeServer;

  const TOKENS: Record<string, string> = {
    'tok-host': 'user-host',
    'tok-alice': 'user-alice',
    'tok-intruder': 'user-intruder',
  };

  beforeAll(async () => {
    authority = new VirtualOfficeAuthority();
    server = await startVirtualOfficeRealtimeServer({
      authority,
      verifySessionToken(token) {
        const userId = TOKENS[token];
        return userId ? { userId } : null;
      },
    });
  });

  afterAll(async () => {
    await server.close();
  });

  it('admits two authorized users via invite, syncs real Socket.IO positions with 0 per-frame DB writes & 0 React churn', async () => {
    const snap0 = authority.createOffice({
      officeId: 'office-p07-1',
      templateId: 'studio-open-v1',
      hostUserId: 'user-host',
      hostDisplayName: 'Owner Host',
      hostAvatarPresetId: 'architect-slate',
    });
    expect(snap0.hostOnline).toBe(true);

    const invite = authority.createInvite({
      officeId: 'office-p07-1',
      actorUserId: 'user-host',
      allowedRole: 'member',
      maxUses: 2,
    });
    const aliceMember = authority.redeemInvite({
      officeId: 'office-p07-1',
      inviteCode: invite.code,
      userId: 'user-alice',
      displayName: 'Alice Teammate',
      avatarPresetId: 'studio-emerald',
    });
    // Office membership NEVER grants source/terminal/runner access
    expect(aliceMember.grantsEngineeringAccess).toBe(false);

    const hostFrameStore = new OfficeFrameStateStore();
    const aliceFrameStore = new OfficeFrameStateStore();

    let reactNotifications = 0;
    const unsub = useWorkspaceEditorStore.subscribe(() => {
      reactNotifications += 1;
    });

    const hostClient = connectOfficeMultiplayerClient({
      serverUrl: server.url,
      officeId: 'office-p07-1',
      token: 'tok-host',
      frameStore: hostFrameStore,
    });
    const aliceClient = connectOfficeMultiplayerClient({
      serverUrl: server.url,
      officeId: 'office-p07-1',
      token: 'tok-alice',
      frameStore: aliceFrameStore,
    });

    try {
      await Promise.all([
        waitForEvent(hostClient.socket, 'office:snapshot'),
        waitForEvent(aliceClient.socket, 'office:snapshot'),
      ]);

      const writesBeforeMoves = authority.getWriteMetrics();

      // Alice moves 2 tiles east (2,2) -> (4,2) — valid open tile
      const movedOnHostPromise = waitForEvent<{
        participant: { userId: string; tileX: number; tileY: number };
      }>(hostClient.socket, 'office:participant_moved');

      const moveAck = await aliceClient.moveTo(4, 2);
      expect(moveAck.accepted).toBe(true);
      expect(moveAck.position?.tileX).toBe(4);
      expect(moveAck.position?.tileY).toBe(2);

      const broadcastToHost = await movedOnHostPromise;
      expect(broadcastToHost.participant.userId).toBe('user-alice');
      expect(broadcastToHost.participant.tileX).toBe(4);
      expect(broadcastToHost.participant.tileY).toBe(2);

      // Verify frame store updated with ZERO React churn and ZERO per-frame DB writes
      expect(hostFrameStore.getEntity('human-user-alice')).toBeDefined();
      expect(reactNotifications).toBe(0);
      const writesAfterMoves = authority.getWriteMetrics();
      expect(writesAfterMoves.transientMovementDbWrites).toBe(0);
      expect(writesAfterMoves.durableMembershipWrites).toBe(
        writesBeforeMoves.durableMembershipWrites,
      );
    } finally {
      unsub();
      hostClient.disconnect();
      aliceClient.disconnect();
    }
  });

  it('denies invalid invites, unauthorized sockets, and invalid/blocked/teleport movements', async () => {
    authority.createOffice({
      officeId: 'office-p07-2',
      templateId: 'studio-open-v1',
      hostUserId: 'user-host',
      hostDisplayName: 'Owner Host',
    });

    // Invalid invite code rejected
    expect(() =>
      authority.redeemInvite({
        officeId: 'office-p07-2',
        inviteCode: 'inv-nonexistent',
        userId: 'user-intruder',
        displayName: 'Intruder',
      }),
    ).toThrowError(ProblemException);

    // Non-member Socket.IO connection denied at handshake
    const intruderClient = connectOfficeMultiplayerClient({
      serverUrl: server.url,
      officeId: 'office-p07-2',
      token: 'tok-intruder',
    });
    const connectErr = await waitForEvent<Error>(intruderClient.socket, 'connect_error');
    expect(connectErr.message).toContain('OFFICE_ADMISSION_DENIED');
    intruderClient.disconnect();

    // Authorized host attempts invalid moves: out-of-bounds, blocked tile (4,4), teleport (20,10)
    const hostClient = connectOfficeMultiplayerClient({
      serverUrl: server.url,
      officeId: 'office-p07-2',
      token: 'tok-host',
    });
    try {
      await waitForEvent(hostClient.socket, 'office:snapshot');

      const oobAck = await hostClient.moveTo(-1, 2);
      expect(oobAck).toMatchObject({ accepted: false, code: 'OUT_OF_BOUNDS' });

      const blockedAck = await hostClient.moveTo(4, 4);
      expect(blockedAck).toMatchObject({ accepted: false, code: 'BLOCKED_TILE' });

      const teleportAck = await hostClient.moveTo(20, 10);
      expect(teleportAck).toMatchObject({ accepted: false, code: 'MAX_STEP_EXCEEDED' });
    } finally {
      hostClient.disconnect();
    }
  });

  it('surfaces host offline truthfully on disconnect and serves authoritative reconnect snapshot', async () => {
    authority.createOffice({
      officeId: 'office-p07-3',
      templateId: 'hybrid-team-v1',
      hostUserId: 'user-host',
      hostDisplayName: 'Owner Host',
    });
    const invite = authority.createInvite({
      officeId: 'office-p07-3',
      actorUserId: 'user-host',
    });
    authority.redeemInvite({
      officeId: 'office-p07-3',
      inviteCode: invite.code,
      userId: 'user-alice',
      displayName: 'Alice',
    });

    const hostClient = connectOfficeMultiplayerClient({
      serverUrl: server.url,
      officeId: 'office-p07-3',
      token: 'tok-host',
    });
    const aliceClient = connectOfficeMultiplayerClient({
      serverUrl: server.url,
      officeId: 'office-p07-3',
      token: 'tok-alice',
    });

    try {
      await Promise.all([
        waitForEvent(hostClient.socket, 'office:snapshot'),
        waitForEvent(aliceClient.socket, 'office:snapshot'),
      ]);

      await aliceClient.moveTo(3, 3);

      // Host disconnects -> Alice receives accurate hostOnline=false (no fake online / no auto failover)
      const hostOfflineEvent = waitForEvent<{ hostOnline: boolean }>(
        aliceClient.socket,
        'office:host_status',
      );
      hostClient.disconnect();
      const statusUpdate = await hostOfflineEvent;
      expect(statusUpdate.hostOnline).toBe(false);

      // Alice requests authoritative reconnect snapshot -> reflects her (3,3) position and hostOnline=false
      const reconnectSnap = await aliceClient.requestSnapshot();
      expect(reconnectSnap.hostOnline).toBe(false);
      expect(reconnectSnap.hostUserId).toBe('user-host');
      const alicePos = reconnectSnap.participants.find((p) => p.userId === 'user-alice');
      expect(alicePos?.tileX).toBe(3);
      expect(alicePos?.tileY).toBe(3);
    } finally {
      hostClient.disconnect();
      aliceClient.disconnect();
    }
  });
});
