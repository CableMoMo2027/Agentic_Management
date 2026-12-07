import { describe, expect, it } from 'vitest';
import {
  type LiveKitRoomServerPort,
  PROPOSED_SPATIAL_AUDIO_DEFAULTS,
  ProblemException,
  resolveLiveKitEndpoint,
  SpatialMediaController,
  VirtualOfficeAuthority,
} from '../../apps/api/dist/index.js';

interface RecordedLiveKitCall {
  readonly op: 'updateSubscriptions' | 'removeParticipant';
  readonly roomName: string;
  readonly identity: string;
  readonly trackSids?: readonly string[];
  readonly subscribe?: boolean;
}

function createRecordingLiveKitPort(): {
  readonly port: LiveKitRoomServerPort;
  readonly calls: RecordedLiveKitCall[];
} {
  const calls: RecordedLiveKitCall[] = [];
  return {
    calls,
    port: {
      async updateSubscriptions(roomName, identity, trackSids, subscribe) {
        calls.push({ op: 'updateSubscriptions', roomName, identity, trackSids, subscribe });
      },
      async removeParticipant(roomName, identity) {
        calls.push({ op: 'removeParticipant', roomName, identity });
      },
    },
  };
}

function walkTo(
  authority: VirtualOfficeAuthority,
  officeId: string,
  userId: string,
  steps: readonly [number, number][],
) {
  for (const [x, y] of steps) {
    const res = authority.validateAndApplyMove({
      officeId,
      userId,
      targetTileX: x,
      targetTileY: y,
    });
    expect(res.accepted).toBe(true);
  }
}

describe('P07-03 (AC-09 & SEC-17): LiveKit spatial voice, private zone isolation & screen share consent', () => {
  it('mints & verifies real livekit-server-sdk JWTs, enforces live-only defaults, and blocks silent cloud fallback', async () => {
    expect(PROPOSED_SPATIAL_AUDIO_DEFAULTS.status).toBe('proposed');
    expect(PROPOSED_SPATIAL_AUDIO_DEFAULTS.liveOnlyDefault).toBe(true);
    expect(PROPOSED_SPATIAL_AUDIO_DEFAULTS.retentionEnabled).toBe(false);

    // No silent cloud fallback when localOnly=true or selfHostedUrl missing
    expect(() =>
      resolveLiveKitEndpoint({
        mode: 'cloud',
        localOnly: true,
        cloudUrl: 'wss://cloud.livekit.example',
        apiKey: 'devkey',
        apiSecret: 'secret-value-at-least-32-chars-long!!',
      }),
    ).toThrowError(ProblemException);

    expect(() =>
      resolveLiveKitEndpoint({
        mode: 'self_hosted',
        localOnly: false,
        cloudUrl: 'wss://cloud.livekit.example',
        apiKey: 'devkey',
        apiSecret: 'secret-value-at-least-32-chars-long!!',
      }),
    ).toThrowError(ProblemException);

    const authority = new VirtualOfficeAuthority();
    authority.createOffice({
      officeId: 'office-media-1',
      templateId: 'studio-open-v1',
      hostUserId: 'user-host',
      hostDisplayName: 'Host',
    });

    const { port } = createRecordingLiveKitPort();
    const media = new SpatialMediaController({
      authority,
      config: {
        mode: 'self_hosted',
        localOnly: true,
        selfHostedUrl: 'ws://127.0.0.1:7880',
        apiKey: 'APIKeyTest123456',
        apiSecret: 'APISecretTest123456789012345678901234567890',
      },
      serverPort: port,
    });

    try {
      // Screen share without consent denied
      await expect(
        media.issueScopedMediaToken({
          officeId: 'office-media-1',
          userId: 'user-host',
          allowScreenShare: true,
          screenShareConsentGranted: false,
        }),
      ).rejects.toBeInstanceOf(ProblemException);

      // Authorized real LiveKit JWT minted & cryptographically verified via TokenVerifier
      const issued = await media.issueScopedMediaToken({
        officeId: 'office-media-1',
        userId: 'user-host',
        allowScreenShare: true,
        screenShareConsentGranted: true,
      });
      expect(issued.mode).toBe('self_hosted');
      expect(issued.endpointUrl).toBe('ws://127.0.0.1:7880');
      expect(issued.liveOnlyDefault).toBe(true);
      expect(issued.retentionEnabled).toBe(false);

      const claims = await media.verifyIssuedToken(issued.token);
      expect(claims.sub).toBe('user-host');
      expect(claims.video?.room).toBe('office:office-media-1');
    } finally {
      media.dispose();
    }
  });

  it('enforces AC-09 private zone zero-hysteresis isolation, open-area hysteresis, screen share stop, and SEC-17 immediate revocation', async () => {
    const authority = new VirtualOfficeAuthority();
    authority.createOffice({
      officeId: 'office-media-2',
      templateId: 'studio-open-v1',
      hostUserId: 'user-host',
      hostDisplayName: 'Host',
    });
    const inv = authority.createInvite({
      officeId: 'office-media-2',
      actorUserId: 'user-host',
      maxUses: 5,
    });
    authority.redeemInvite({
      officeId: 'office-media-2',
      inviteCode: inv.code,
      userId: 'user-alice',
      displayName: 'Alice',
    });
    authority.redeemInvite({
      officeId: 'office-media-2',
      inviteCode: inv.code,
      userId: 'user-bob',
      displayName: 'Bob',
    });

    const { port, calls } = createRecordingLiveKitPort();
    const media = new SpatialMediaController({
      authority,
      config: {
        mode: 'self_hosted',
        localOnly: true,
        selfHostedUrl: 'ws://127.0.0.1:7880',
        apiKey: 'APIKeyTest123456',
        apiSecret: 'APISecretTest123456789012345678901234567890',
      },
      serverPort: port,
    });

    try {
      media.registerAudioTrack('office-media-2', 'user-host', 'TR_AUDIO_HOST');
      media.registerAudioTrack('office-media-2', 'user-alice', 'TR_AUDIO_ALICE');
      media.registerAudioTrack('office-media-2', 'user-bob', 'TR_AUDIO_BOB');

      // 1. All 3 at spawn (2,2) in open_workspace -> everyone subscribes to nearby tracks
      const s1 = await media.reconcileSpatialSubscriptions('office-media-2', { nowMs: 1000 });
      expect(s1.find((x) => x.listenerUserId === 'user-host')?.subscribedTrackSids).toContain(
        'TR_AUDIO_ALICE',
      );

      // 2. Open-area hysteresis: move Alice to (8,2) -> distance 6 >= exitRadius(6), first tick starts debounce
      walkTo(authority, 'office-media-2', 'user-alice', [
        [5, 2],
        [8, 2],
      ]);
      const s2BeforeDebounce = await media.reconcileSpatialSubscriptions('office-media-2', {
        nowMs: 1100,
      });
      // Still subscribed during 300ms debounce window
      expect(
        s2BeforeDebounce.find((x) => x.listenerUserId === 'user-host')?.subscribedTrackSids,
      ).toContain('TR_AUDIO_ALICE');

      const s2AfterDebounce = await media.reconcileSpatialSubscriptions('office-media-2', {
        nowMs: 1500,
      });
      expect(
        s2AfterDebounce.find((x) => x.listenerUserId === 'user-host')?.subscribedTrackSids,
      ).not.toContain('TR_AUDIO_ALICE');

      // 3. AC-09 Private Zone Isolation (ZERO hysteresis):
      // Walk Alice and Bob into zone-private-review (x:15..22, y:1..6) via open doorway at y=4
      walkTo(authority, 'office-media-2', 'user-alice', [
        [11, 4],
        [14, 4],
        [16, 4],
      ]);
      walkTo(authority, 'office-media-2', 'user-bob', [
        [5, 2],
        [8, 2],
        [11, 4],
        [14, 4],
        [16, 3],
      ]);

      // Walk Host right outside the private wall at (13,4) — distance 3 tiles (< normal radius 5!),
      // yet private zone MUST block subscriptions immediately with ZERO hysteresis!
      walkTo(authority, 'office-media-2', 'user-host', [
        [5, 2],
        [8, 2],
        [11, 4],
        [13, 4],
      ]);

      const sPrivate = await media.reconcileSpatialSubscriptions('office-media-2', { nowMs: 2000 });
      const hostSubs = sPrivate.find((x) => x.listenerUserId === 'user-host')?.subscribedTrackSids;
      const aliceSubs = sPrivate.find(
        (x) => x.listenerUserId === 'user-alice',
      )?.subscribedTrackSids;
      expect(hostSubs).toEqual([]);
      expect(aliceSubs).toEqual(['TR_AUDIO_BOB']);

      // 4. Screen share consent & explicit stop
      expect(() =>
        media.startScreenShare({
          officeId: 'office-media-2',
          userId: 'user-alice',
          trackSid: 'TR_SCREEN_ALICE',
          consentGranted: false,
        }),
      ).toThrowError(ProblemException);

      media.startScreenShare({
        officeId: 'office-media-2',
        userId: 'user-alice',
        trackSid: 'TR_SCREEN_ALICE',
        consentGranted: true,
      });
      const sWithShare = await media.reconcileSpatialSubscriptions('office-media-2', {
        nowMs: 2100,
      });
      expect(
        sWithShare.find((x) => x.listenerUserId === 'user-bob')?.subscribedTrackSids,
      ).toContain('TR_SCREEN_ALICE');
      // Host outside private room STILL cannot see Alice's screen share
      expect(sWithShare.find((x) => x.listenerUserId === 'user-host')?.subscribedTrackSids).toEqual(
        [],
      );

      await media.stopScreenShare('office-media-2', 'user-alice');
      expect(media.getActiveScreenShare('office-media-2', 'user-alice')).toBeNull();

      // 5. SEC-17: Revoking Bob immediately calls LiveKit removeParticipant server-side before JWT expiry
      calls.length = 0;
      authority.revokeMember('office-media-2', 'user-host', 'user-bob');
      // Wait microtask for async revocation listener
      await new Promise((r) => setTimeout(r, 15));
      expect(
        calls.some(
          (c) =>
            c.op === 'removeParticipant' &&
            c.roomName === 'office:office-media-2' &&
            c.identity === 'user-bob',
        ),
      ).toBe(true);
    } finally {
      media.dispose();
    }
  });
});
