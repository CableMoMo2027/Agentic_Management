import { AccessToken, RoomServiceClient, TokenVerifier, TrackSource } from 'livekit-server-sdk';
import { ProblemException } from './problem.js';
import {
  OFFICE_TEMPLATES,
  type OfficeParticipantPosition,
  type VirtualOfficeAuthority,
} from './virtual-office-gateway.js';

export type LiveKitDeploymentMode = 'self_hosted' | 'cloud';

export type SpatialAudioRangeMode = 'whisper' | 'normal' | 'shout';

export interface ProposedSpatialAudioDefaults {
  readonly status: 'proposed';
  readonly rangesTiles: Readonly<Record<SpatialAudioRangeMode, number>>;
  readonly hysteresisExitMarginTiles: number;
  readonly debounceMs: number;
  readonly privateZoneHysteresisTiles: 0;
  readonly liveOnlyDefault: true;
  readonly retentionEnabled: false;
}

/**
 * Proposed spatial audio defaults (`VIRTUAL_OFFICE.md`, Decision 022/023).
 * Explicitly marked `status: 'proposed'` pending calibration; private zones ALWAYS use 0 hysteresis.
 */
export const PROPOSED_SPATIAL_AUDIO_DEFAULTS: ProposedSpatialAudioDefaults = {
  status: 'proposed',
  rangesTiles: {
    whisper: 2,
    normal: 5,
    shout: 10,
  },
  hysteresisExitMarginTiles: 1,
  debounceMs: 300,
  privateZoneHysteresisTiles: 0,
  liveOnlyDefault: true,
  retentionEnabled: false,
} as const;

export interface LiveKitEndpointConfig {
  readonly mode: LiveKitDeploymentMode;
  readonly localOnly: boolean;
  readonly selfHostedUrl?: string;
  readonly cloudUrl?: string;
  readonly apiKey: string;
  readonly apiSecret: string;
}

export interface LiveKitRoomServerPort {
  updateSubscriptions(
    roomName: string,
    identity: string,
    trackSids: string[],
    subscribe: boolean,
  ): Promise<void>;
  removeParticipant(roomName: string, identity: string): Promise<void>;
}

/**
 * Creates a real `livekit-server-sdk@2.20.1` `RoomServiceClient` adapter for production LiveKit servers.
 */
export function createLiveKitServerPort(
  hostUrl: string,
  apiKey: string,
  apiSecret: string,
): LiveKitRoomServerPort {
  const client = new RoomServiceClient(hostUrl, apiKey, apiSecret);
  return {
    async updateSubscriptions(roomName, identity, trackSids, subscribe) {
      await client.updateSubscriptions(roomName, identity, trackSids, subscribe);
    },
    async removeParticipant(roomName, identity) {
      await client.removeParticipant(roomName, identity);
    },
  };
}

/**
 * Selects LiveKit endpoint with zero silent cloud fallback (`P07-03`, Decision 044).
 */
export function resolveLiveKitEndpoint(config: LiveKitEndpointConfig): {
  readonly mode: LiveKitDeploymentMode;
  readonly url: string;
} {
  if (config.localOnly && config.mode === 'cloud') {
    throw new ProblemException({
      type: 'urn:agentic:problem:media-cloud-fallback-forbidden',
      title: 'Cloud LiveKit endpoint is forbidden under localOnly mode (no silent cloud fallback)',
      status: 403,
      category: 'security',
      code: 'UNAUTHORIZED_MEDIA_CLOUD_FALLBACK',
      retriable: false,
    });
  }

  if (config.mode === 'self_hosted') {
    if (!config.selfHostedUrl) {
      throw new ProblemException({
        type: 'urn:agentic:problem:self-hosted-livekit-missing',
        title: 'Self-hosted LiveKit URL is not configured; refusing silent cloud fallback',
        status: 503,
        category: 'transient',
        code: 'SELF_HOSTED_MEDIA_UNAVAILABLE',
        retriable: true,
      });
    }
    return { mode: 'self_hosted', url: config.selfHostedUrl };
  }

  if (!config.cloudUrl) {
    throw new ProblemException({
      type: 'urn:agentic:problem:cloud-livekit-missing',
      title: 'Cloud LiveKit URL is not configured',
      status: 503,
      category: 'transient',
      code: 'CLOUD_MEDIA_UNAVAILABLE',
      retriable: true,
    });
  }
  return { mode: 'cloud', url: config.cloudUrl };
}

export interface IssuedMediaToken {
  readonly token: string;
  readonly roomName: string;
  readonly identity: string;
  readonly endpointUrl: string;
  readonly mode: LiveKitDeploymentMode;
  readonly canPublishScreenShare: boolean;
  readonly liveOnlyDefault: true;
  readonly retentionEnabled: false;
}

export interface ActiveScreenShareSession {
  readonly officeId: string;
  readonly userId: string;
  readonly trackSid: string;
  readonly consentGranted: true;
  readonly startedAt: string;
  readonly liveOnlyDefault: true;
  readonly retentionEnabled: false;
}

export interface SpatialSubscriptionState {
  readonly officeId: string;
  readonly listenerUserId: string;
  readonly subscribedTrackSids: readonly string[];
}

/**
 * Trusted server-side Spatial Voice & Screen Sharing Media Controller (`P07-03`, `AC-09`, `SEC-17`).
 *
 * - Issues scoped `livekit-server-sdk` JWTs with explicit screen-share consent and live-only default.
 * - Applies Schmitt-trigger hysteresis (`enter <= R`, `exit >= R + 1` with `>= 300ms` debounce)
 *   for open-area proximity subscriptions.
 * - Enforces **zero-hysteresis server-side isolation** (`updateSubscriptions` / `removeParticipant`)
 *   immediately on private zone boundaries (`AC-09`) or membership revocation (`SEC-17`), never
 *   relying on client mute or waiting for JWT TTL expiry.
 */
export class SpatialMediaController {
  readonly defaults = PROPOSED_SPATIAL_AUDIO_DEFAULTS;

  private readonly authority: VirtualOfficeAuthority;
  private readonly config: LiveKitEndpointConfig;
  private readonly serverPort: LiveKitRoomServerPort;
  private readonly audioTracks = new Map<string, string>(); // `${officeId}:${userId}` -> trackSid
  private readonly screenShares = new Map<string, ActiveScreenShareSession>();
  private readonly subscriptions = new Map<string, Set<string>>(); // `${officeId}:${listenerId}` -> Set<trackSid>
  private readonly pendingExitSinceMs = new Map<string, number>(); // `${officeId}:${listenerId}:${trackSid}` -> timestamp
  private readonly unsubscribeRevoke: () => void;

  constructor(options: {
    readonly authority: VirtualOfficeAuthority;
    readonly config: LiveKitEndpointConfig;
    readonly serverPort?: LiveKitRoomServerPort;
  }) {
    this.authority = options.authority;
    this.config = options.config;
    const resolved = resolveLiveKitEndpoint(options.config);
    this.serverPort =
      options.serverPort ??
      createLiveKitServerPort(resolved.url, options.config.apiKey, options.config.apiSecret);

    // SEC-17: Immediately remove revoked participants from LiveKit server-side before JWT TTL expires
    this.unsubscribeRevoke = this.authority.onMemberRevoked((officeId, userId) => {
      void this.enforceImmediateRevocation(officeId, userId);
    });
  }

  dispose(): void {
    this.unsubscribeRevoke();
  }

  async issueScopedMediaToken(input: {
    readonly officeId: string;
    readonly userId: string;
    readonly allowScreenShare?: boolean;
    readonly screenShareConsentGranted?: boolean;
    readonly ttlSeconds?: number;
  }): Promise<IssuedMediaToken> {
    if (!this.authority.isAuthorizedMember(input.officeId, input.userId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:media-unauthorized',
        title: `User '${input.userId}' is not an authorized member of office '${input.officeId}'`,
        status: 403,
        category: 'security',
        code: 'MEDIA_ACCESS_DENIED',
        retriable: false,
      });
    }

    if (input.allowScreenShare && !input.screenShareConsentGranted) {
      throw new ProblemException({
        type: 'urn:agentic:problem:screen-share-consent-required',
        title: 'Explicit user consent is required before granting screen-share publish permission',
        status: 403,
        category: 'security',
        code: 'SCREEN_SHARE_CONSENT_REQUIRED',
        retriable: false,
      });
    }

    const endpoint = resolveLiveKitEndpoint(this.config);
    const roomName = `office:${input.officeId}`;
    const canPublishSources: TrackSource[] = [TrackSource.MICROPHONE];
    if (input.allowScreenShare && input.screenShareConsentGranted) {
      canPublishSources.push(TrackSource.SCREEN_SHARE);
    }

    const at = new AccessToken(this.config.apiKey, this.config.apiSecret, {
      identity: input.userId,
      ttl: input.ttlSeconds ?? 600,
    });
    at.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishSources,
    });

    const jwt = await at.toJwt();
    return {
      token: jwt,
      roomName,
      identity: input.userId,
      endpointUrl: endpoint.url,
      mode: endpoint.mode,
      canPublishScreenShare: Boolean(input.allowScreenShare && input.screenShareConsentGranted),
      liveOnlyDefault: true,
      retentionEnabled: false,
    };
  }

  async verifyIssuedToken(jwt: string) {
    const verifier = new TokenVerifier(this.config.apiKey, this.config.apiSecret);
    return verifier.verify(jwt);
  }

  registerAudioTrack(officeId: string, userId: string, trackSid: string): void {
    if (!this.authority.isAuthorizedMember(officeId, userId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:media-unauthorized',
        title: `User '${userId}' cannot publish audio track in office '${officeId}'`,
        status: 403,
        category: 'security',
        code: 'MEDIA_ACCESS_DENIED',
        retriable: false,
      });
    }
    this.audioTracks.set(`${officeId}:${userId}`, trackSid);
  }

  startScreenShare(input: {
    readonly officeId: string;
    readonly userId: string;
    readonly trackSid: string;
    readonly consentGranted: boolean;
  }): ActiveScreenShareSession {
    if (!this.authority.isAuthorizedMember(input.officeId, input.userId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:media-unauthorized',
        title: `User '${input.userId}' cannot screen share in office '${input.officeId}'`,
        status: 403,
        category: 'security',
        code: 'MEDIA_ACCESS_DENIED',
        retriable: false,
      });
    }
    if (!input.consentGranted) {
      throw new ProblemException({
        type: 'urn:agentic:problem:screen-share-consent-required',
        title: 'Explicit consent is required before starting screen share',
        status: 403,
        category: 'security',
        code: 'SCREEN_SHARE_CONSENT_REQUIRED',
        retriable: false,
      });
    }
    const session: ActiveScreenShareSession = {
      officeId: input.officeId,
      userId: input.userId,
      trackSid: input.trackSid,
      consentGranted: true,
      startedAt: new Date().toISOString(),
      liveOnlyDefault: true,
      retentionEnabled: false,
    };
    this.screenShares.set(`${input.officeId}:${input.userId}`, session);
    return session;
  }

  async stopScreenShare(officeId: string, userId: string): Promise<boolean> {
    const key = `${officeId}:${userId}`;
    const existing = this.screenShares.get(key);
    if (!existing) return false;
    this.screenShares.delete(key);

    // Unsubscribe all listeners from the stopped screen share track server-side
    const roomName = `office:${officeId}`;
    for (const [subKey, trackSet] of this.subscriptions.entries()) {
      if (!subKey.startsWith(`${officeId}:`)) continue;
      if (trackSet.delete(existing.trackSid)) {
        const listenerId = subKey.slice(`${officeId}:`.length);
        await this.serverPort.updateSubscriptions(roomName, listenerId, [existing.trackSid], false);
      }
    }
    return true;
  }

  getActiveScreenShare(officeId: string, userId: string): ActiveScreenShareSession | null {
    return this.screenShares.get(`${officeId}:${userId}`) ?? null;
  }

  /**
   * Reconciles server-side LiveKit track subscriptions for every participant in `officeId`
   * based on authoritative positions, private acoustic zones (`AC-09`, 0 hysteresis), and
   * open-area spatial proximity hysteresis (`enter <= R`, `exit >= R + 1` with `>= 300ms` debounce).
   */
  async reconcileSpatialSubscriptions(
    officeId: string,
    options?: { readonly rangeMode?: SpatialAudioRangeMode; readonly nowMs?: number },
  ): Promise<readonly SpatialSubscriptionState[]> {
    const snap = this.authority.getSnapshot(officeId);
    const template = OFFICE_TEMPLATES[snap.templateId];
    const privateZoneIds = new Set(
      template.zones.filter((z) => z.privateAcoustic).map((z) => z.id),
    );
    const enterRadius = this.defaults.rangesTiles[options?.rangeMode ?? 'normal'];
    const exitRadius = enterRadius + this.defaults.hysteresisExitMarginTiles;
    const nowMs = options?.nowMs ?? Date.now();
    const roomName = `office:${officeId}`;

    const results: SpatialSubscriptionState[] = [];

    for (const listener of snap.participants) {
      const listenerKey = `${officeId}:${listener.userId}`;
      const currentSubs = this.subscriptions.get(listenerKey) ?? new Set<string>();
      this.subscriptions.set(listenerKey, currentSubs);

      const toSubscribe: string[] = [];
      const toUnsubscribe: string[] = [];

      const listenerPrivate = Boolean(listener.zoneId && privateZoneIds.has(listener.zoneId));

      for (const speaker of snap.participants) {
        if (speaker.userId === listener.userId) continue;
        const speakerTrackSids: string[] = [];
        const audioSid = this.audioTracks.get(`${officeId}:${speaker.userId}`);
        if (audioSid) speakerTrackSids.push(audioSid);
        const shareSession = this.screenShares.get(`${officeId}:${speaker.userId}`);
        if (shareSession) speakerTrackSids.push(shareSession.trackSid);

        if (speakerTrackSids.length === 0) continue;

        const speakerPrivate = Boolean(speaker.zoneId && privateZoneIds.has(speaker.zoneId));
        const samePrivateZone =
          listenerPrivate && speakerPrivate && listener.zoneId === speaker.zoneId;
        const crossedPrivateBoundary = (listenerPrivate || speakerPrivate) && !samePrivateZone;

        for (const trackSid of speakerTrackSids) {
          const isSubscribed = currentSubs.has(trackSid);
          const exitKey = `${officeId}:${listener.userId}:${trackSid}`;

          // AC-09 / SEC-17: Private zone boundary has ZERO hysteresis — drop immediately!
          if (crossedPrivateBoundary) {
            this.pendingExitSinceMs.delete(exitKey);
            if (isSubscribed) {
              currentSubs.delete(trackSid);
              toUnsubscribe.push(trackSid);
            }
            continue;
          }

          // Same private zone: always subscribe immediately
          if (samePrivateZone) {
            this.pendingExitSinceMs.delete(exitKey);
            if (!isSubscribed) {
              currentSubs.add(trackSid);
              toSubscribe.push(trackSid);
            }
            continue;
          }

          // Open area: Euclidean tile distance with Schmitt-trigger hysteresis + debounce
          const dist = tileDistance(listener, speaker);
          if (!isSubscribed) {
            this.pendingExitSinceMs.delete(exitKey);
            if (dist <= enterRadius) {
              currentSubs.add(trackSid);
              toSubscribe.push(trackSid);
            }
          } else if (dist >= exitRadius) {
            const since = this.pendingExitSinceMs.get(exitKey);
            if (since === undefined) {
              this.pendingExitSinceMs.set(exitKey, nowMs);
            } else if (nowMs - since >= this.defaults.debounceMs) {
              this.pendingExitSinceMs.delete(exitKey);
              currentSubs.delete(trackSid);
              toUnsubscribe.push(trackSid);
            }
          } else {
            // Inside deadband (enterRadius < dist < exitRadius): cancel pending exit
            this.pendingExitSinceMs.delete(exitKey);
          }
        }
      }

      if (toUnsubscribe.length > 0) {
        await this.serverPort.updateSubscriptions(roomName, listener.userId, toUnsubscribe, false);
      }
      if (toSubscribe.length > 0) {
        await this.serverPort.updateSubscriptions(roomName, listener.userId, toSubscribe, true);
      }

      results.push({
        officeId,
        listenerUserId: listener.userId,
        subscribedTrackSids: Array.from(currentSubs),
      });
    }

    return results;
  }

  /**
   * SEC-17: Immediately drops all tracks and removes a revoked participant via LiveKit Server API.
   */
  async enforceImmediateRevocation(officeId: string, revokedUserId: string): Promise<void> {
    const roomName = `office:${officeId}`;
    const listenerKey = `${officeId}:${revokedUserId}`;
    const subs = this.subscriptions.get(listenerKey);
    if (subs && subs.size > 0) {
      await this.serverPort.updateSubscriptions(roomName, revokedUserId, Array.from(subs), false);
      subs.clear();
    }
    this.subscriptions.delete(listenerKey);
    this.audioTracks.delete(listenerKey);
    this.screenShares.delete(listenerKey);
    await this.serverPort.removeParticipant(roomName, revokedUserId);
  }
}

function tileDistance(a: OfficeParticipantPosition, b: OfficeParticipantPosition): number {
  return Math.hypot(a.tileX - b.tileX, a.tileY - b.tileY);
}
