import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as SocketIoServer } from 'socket.io';
import { ProblemException } from './problem.js';

export type OfficeTemplateId = 'studio-open-v1' | 'hybrid-team-v1';

export type OfficeMemberRole = 'host' | 'member' | 'guest';

export type OfficePresenceState = 'online' | 'away' | 'dnd' | 'offline';

export interface OfficeTemplateZone {
  readonly id: string;
  readonly name: string;
  readonly kind: 'open_workspace' | 'private_meeting' | 'lounge' | 'ai_consultation';
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly privateAcoustic: boolean;
}

export interface OfficeTemplateSpec {
  readonly id: OfficeTemplateId;
  readonly name: string;
  readonly widthTiles: number;
  readonly heightTiles: number;
  readonly defaultSpawn: { readonly tileX: number; readonly tileY: number };
  readonly blockedTiles: readonly { readonly x: number; readonly y: number }[];
  readonly zones: readonly OfficeTemplateZone[];
}

export const OFFICE_TEMPLATES: Readonly<Record<OfficeTemplateId, OfficeTemplateSpec>> = {
  'studio-open-v1': {
    id: 'studio-open-v1',
    name: 'Open Engineering Studio',
    widthTiles: 24,
    heightTiles: 16,
    defaultSpawn: { tileX: 2, tileY: 2 },
    blockedTiles: [
      { x: 0, y: 0 },
      { x: 14, y: 1 },
      { x: 14, y: 2 },
      { x: 14, y: 3 },
      { x: 4, y: 4 },
      { x: 5, y: 4 },
    ],
    zones: [
      {
        id: 'zone-open-eng',
        name: 'Open Workspace',
        kind: 'open_workspace',
        x: 1,
        y: 1,
        width: 13,
        height: 9,
        privateAcoustic: false,
      },
      {
        id: 'zone-private-review',
        name: 'Private Meeting Room',
        kind: 'private_meeting',
        x: 15,
        y: 1,
        width: 8,
        height: 6,
        privateAcoustic: true,
      },
      {
        id: 'zone-ai-consult',
        name: 'AI Consultation Bay',
        kind: 'ai_consultation',
        x: 15,
        y: 8,
        width: 8,
        height: 7,
        privateAcoustic: false,
      },
      {
        id: 'zone-lounge',
        name: 'Team Lounge',
        kind: 'lounge',
        x: 1,
        y: 11,
        width: 13,
        height: 4,
        privateAcoustic: false,
      },
    ],
  },
  'hybrid-team-v1': {
    id: 'hybrid-team-v1',
    name: 'Hybrid Collaboration Floor',
    widthTiles: 20,
    heightTiles: 14,
    defaultSpawn: { tileX: 2, tileY: 2 },
    blockedTiles: [
      { x: 0, y: 0 },
      { x: 10, y: 1 },
      { x: 10, y: 2 },
    ],
    zones: [
      {
        id: 'zone-open-floor',
        name: 'Open Floor',
        kind: 'open_workspace',
        x: 1,
        y: 1,
        width: 9,
        height: 12,
        privateAcoustic: false,
      },
      {
        id: 'zone-private-huddle',
        name: 'Private Huddle',
        kind: 'private_meeting',
        x: 11,
        y: 1,
        width: 8,
        height: 6,
        privateAcoustic: true,
      },
      {
        id: 'zone-lounge-east',
        name: 'Lounge',
        kind: 'lounge',
        x: 11,
        y: 8,
        width: 8,
        height: 5,
        privateAcoustic: false,
      },
    ],
  },
};

export interface OfficeInviteRecord {
  readonly code: string;
  readonly officeId: string;
  readonly issuedByUserId: string;
  readonly allowedRole: Exclude<OfficeMemberRole, 'host'>;
  readonly maxUses: number;
  usedCount: number;
  readonly expiresAtMs: number;
  revoked: boolean;
}

export interface OfficeMemberRecord {
  readonly userId: string;
  readonly displayName: string;
  readonly role: OfficeMemberRole;
  readonly avatarPresetId: string;
  /** Office membership NEVER grants source/terminal/runner access (AGENTS.md hard constraint). */
  readonly grantsEngineeringAccess: false;
  revoked: boolean;
}

export interface OfficeParticipantPosition {
  readonly userId: string;
  readonly displayName: string;
  readonly role: OfficeMemberRole;
  readonly avatarPresetId: string;
  readonly tileX: number;
  readonly tileY: number;
  readonly zoneId: string | null;
  readonly presence: OfficePresenceState;
}

export interface OfficeRoomSnapshot {
  readonly officeId: string;
  readonly templateId: OfficeTemplateId;
  readonly authorityEpoch: number;
  readonly hostUserId: string;
  readonly hostOnline: boolean;
  readonly sequenceNumber: number;
  readonly participants: readonly OfficeParticipantPosition[];
}

export interface MoveValidationResult {
  readonly accepted: boolean;
  readonly code:
    | 'OK'
    | 'NOT_AUTHORIZED_MEMBER'
    | 'OUT_OF_BOUNDS'
    | 'BLOCKED_TILE'
    | 'MAX_STEP_EXCEEDED';
  readonly position?: OfficeParticipantPosition;
  readonly sequenceNumber?: number;
}

interface OfficeRoomState {
  readonly officeId: string;
  readonly template: OfficeTemplateSpec;
  readonly blockedSet: ReadonlySet<string>;
  readonly hostUserId: string;
  hostOnline: boolean;
  authorityEpoch: number;
  sequenceNumber: number;
  readonly members: Map<string, OfficeMemberRecord>;
  readonly invites: Map<string, OfficeInviteRecord>;
  /** Transient positions live strictly in authoritative server memory (0 DB writes per frame). */
  readonly positions: Map<
    string,
    { tileX: number; tileY: number; zoneId: string | null; presence: OfficePresenceState }
  >;
}

const MAX_MOVE_STEP_TILES = 3;

function resolveZoneForTile(
  template: OfficeTemplateSpec,
  tileX: number,
  tileY: number,
): string | null {
  for (const z of template.zones) {
    if (tileX >= z.x && tileX < z.x + z.width && tileY >= z.y && tileY < z.y + z.height) {
      return z.id;
    }
  }
  return null;
}

/**
 * Authoritative multiplayer office authority (`P07-01`).
 *
 * Manages office templates, invites/admission, single-host authority (no automatic failover),
 * transient in-memory movement validation (0 per-frame DB writes), and reconnect snapshots.
 */
export class VirtualOfficeAuthority {
  private readonly rooms = new Map<string, OfficeRoomState>();
  private readonly revokeListeners = new Set<(officeId: string, userId: string) => void>();
  private durableMembershipWrites = 0;
  private transientMovementDbWrites = 0;

  onMemberRevoked(listener: (officeId: string, userId: string) => void): () => void {
    this.revokeListeners.add(listener);
    return () => {
      this.revokeListeners.delete(listener);
    };
  }

  createOffice(input: {
    readonly officeId?: string;
    readonly templateId: OfficeTemplateId;
    readonly hostUserId: string;
    readonly hostDisplayName: string;
    readonly hostAvatarPresetId?: string;
  }): OfficeRoomSnapshot {
    const template = OFFICE_TEMPLATES[input.templateId];
    if (!template) {
      throw new ProblemException({
        type: 'urn:agentic:problem:invalid-template',
        title: `Unknown office template '${String(input.templateId)}'`,
        status: 400,
        category: 'permanent',
        code: 'INVALID_OFFICE_TEMPLATE',
        retriable: false,
      });
    }

    const officeId = input.officeId ?? `office-${randomUUID().slice(0, 8)}`;
    const blockedSet = new Set(template.blockedTiles.map((t) => `${t.x},${t.y}`));
    const members = new Map<string, OfficeMemberRecord>();
    members.set(input.hostUserId, {
      userId: input.hostUserId,
      displayName: input.hostDisplayName,
      role: 'host',
      avatarPresetId: input.hostAvatarPresetId ?? 'architect-slate',
      grantsEngineeringAccess: false,
      revoked: false,
    });

    const positions = new Map<
      string,
      { tileX: number; tileY: number; zoneId: string | null; presence: OfficePresenceState }
    >();
    positions.set(input.hostUserId, {
      tileX: template.defaultSpawn.tileX,
      tileY: template.defaultSpawn.tileY,
      zoneId: resolveZoneForTile(
        template,
        template.defaultSpawn.tileX,
        template.defaultSpawn.tileY,
      ),
      presence: 'online',
    });

    const room: OfficeRoomState = {
      officeId,
      template,
      blockedSet,
      hostUserId: input.hostUserId,
      hostOnline: true,
      authorityEpoch: 1,
      sequenceNumber: 1,
      members,
      invites: new Map(),
      positions,
    };

    this.rooms.set(officeId, room);
    this.durableMembershipWrites += 1;
    return this.getSnapshot(officeId);
  }

  createInvite(input: {
    readonly officeId: string;
    readonly actorUserId: string;
    readonly allowedRole?: Exclude<OfficeMemberRole, 'host'>;
    readonly maxUses?: number;
    readonly ttlMs?: number;
  }): OfficeInviteRecord {
    const room = this.requireRoom(input.officeId);
    if (room.hostUserId !== input.actorUserId) {
      throw new ProblemException({
        type: 'urn:agentic:problem:forbidden-invite',
        title: 'Only the office host can create invite codes',
        status: 403,
        category: 'security',
        code: 'OFFICE_INVITE_FORBIDDEN',
        retriable: false,
      });
    }
    const code = `inv-${randomBytes(6).toString('hex')}`;
    const record: OfficeInviteRecord = {
      code,
      officeId: room.officeId,
      issuedByUserId: input.actorUserId,
      allowedRole: input.allowedRole ?? 'member',
      maxUses: Math.max(1, input.maxUses ?? 10),
      usedCount: 0,
      expiresAtMs: Date.now() + Math.max(1000, input.ttlMs ?? 3_600_000),
      revoked: false,
    };
    room.invites.set(code, record);
    this.durableMembershipWrites += 1;
    return record;
  }

  redeemInvite(input: {
    readonly officeId: string;
    readonly inviteCode: string;
    readonly userId: string;
    readonly displayName: string;
    readonly avatarPresetId?: string;
    readonly nowMs?: number;
  }): OfficeMemberRecord {
    const room = this.requireRoom(input.officeId);
    const invite = room.invites.get(input.inviteCode);
    const now = input.nowMs ?? Date.now();

    if (
      !invite ||
      invite.revoked ||
      invite.usedCount >= invite.maxUses ||
      now > invite.expiresAtMs
    ) {
      throw new ProblemException({
        type: 'urn:agentic:problem:invalid-invite',
        title: 'Office invite code is invalid, expired, exhausted, or revoked',
        status: 403,
        category: 'security',
        code: 'INVALID_OFFICE_INVITE',
        retriable: false,
      });
    }

    invite.usedCount += 1;
    const member: OfficeMemberRecord = {
      userId: input.userId,
      displayName: input.displayName,
      role: invite.allowedRole,
      avatarPresetId: input.avatarPresetId ?? 'builder-cobalt',
      grantsEngineeringAccess: false,
      revoked: false,
    };
    room.members.set(input.userId, member);
    room.positions.set(input.userId, {
      tileX: room.template.defaultSpawn.tileX,
      tileY: room.template.defaultSpawn.tileY,
      zoneId: resolveZoneForTile(
        room.template,
        room.template.defaultSpawn.tileX,
        room.template.defaultSpawn.tileY,
      ),
      presence: 'online',
    });
    room.sequenceNumber += 1;
    this.durableMembershipWrites += 1;
    return member;
  }

  revokeMember(officeId: string, actorUserId: string, targetUserId: string): void {
    const room = this.requireRoom(officeId);
    if (room.hostUserId !== actorUserId) {
      throw new ProblemException({
        type: 'urn:agentic:problem:forbidden-revoke',
        title: 'Only the office host can revoke office members',
        status: 403,
        category: 'security',
        code: 'OFFICE_REVOKE_FORBIDDEN',
        retriable: false,
      });
    }
    const member = room.members.get(targetUserId);
    if (member) {
      member.revoked = true;
      room.positions.delete(targetUserId);
      room.sequenceNumber += 1;
      this.durableMembershipWrites += 1;
      for (const listener of this.revokeListeners) {
        listener(officeId, targetUserId);
      }
    }
  }

  /**
   * Single authoritative presence mutation (never duplicated in a separate presence store).
   */
  setMemberPresence(
    officeId: string,
    userId: string,
    presence: OfficePresenceState,
  ): OfficeParticipantPosition {
    const room = this.requireRoom(officeId);
    const member = room.members.get(userId);
    if (!member || member.revoked) {
      throw new ProblemException({
        type: 'urn:agentic:problem:not-office-member',
        title: `User '${userId}' is not an active member of office '${officeId}'`,
        status: 403,
        category: 'security',
        code: 'OFFICE_MEMBER_REQUIRED',
        retriable: false,
      });
    }
    const pos = room.positions.get(userId) ?? {
      tileX: room.template.defaultSpawn.tileX,
      tileY: room.template.defaultSpawn.tileY,
      zoneId: resolveZoneForTile(
        room.template,
        room.template.defaultSpawn.tileX,
        room.template.defaultSpawn.tileY,
      ),
      presence,
    };
    pos.presence = presence;
    room.positions.set(userId, pos);
    room.sequenceNumber += 1;
    return {
      userId: member.userId,
      displayName: member.displayName,
      role: member.role,
      avatarPresetId: member.avatarPresetId,
      tileX: pos.tileX,
      tileY: pos.tileY,
      zoneId: pos.zoneId,
      presence: pos.presence,
    };
  }

  getMemberPresence(officeId: string, userId: string): OfficePresenceState | null {
    const room = this.rooms.get(officeId);
    if (!room) return null;
    const member = room.members.get(userId);
    if (!member || member.revoked) return null;
    return room.positions.get(userId)?.presence ?? 'offline';
  }

  isAuthorizedMember(officeId: string, userId: string): boolean {
    const room = this.rooms.get(officeId);
    if (!room) return false;
    const member = room.members.get(userId);
    return Boolean(member && !member.revoked);
  }

  setHostOnline(officeId: string, online: boolean): OfficeRoomSnapshot {
    const room = this.requireRoom(officeId);
    room.hostOnline = online;
    const hostPos = room.positions.get(room.hostUserId);
    if (hostPos) {
      hostPos.presence = online ? 'online' : 'offline';
    }
    room.sequenceNumber += 1;
    return this.getSnapshot(officeId);
  }

  /**
   * Authoritative transient movement validation (0 per-frame DB writes).
   * Rejects out-of-bounds, collision tiles, and teleport steps > MAX_MOVE_STEP_TILES.
   */
  validateAndApplyMove(input: {
    readonly officeId: string;
    readonly userId: string;
    readonly targetTileX: number;
    readonly targetTileY: number;
  }): MoveValidationResult {
    const room = this.rooms.get(input.officeId);
    if (!room) {
      return { accepted: false, code: 'NOT_AUTHORIZED_MEMBER' };
    }
    const member = room.members.get(input.userId);
    if (!member || member.revoked) {
      return { accepted: false, code: 'NOT_AUTHORIZED_MEMBER' };
    }

    if (!Number.isFinite(input.targetTileX) || !Number.isFinite(input.targetTileY)) {
      return { accepted: false, code: 'OUT_OF_BOUNDS' };
    }

    const tx = Math.trunc(input.targetTileX);
    const ty = Math.trunc(input.targetTileY);

    if (tx < 0 || ty < 0 || tx >= room.template.widthTiles || ty >= room.template.heightTiles) {
      return { accepted: false, code: 'OUT_OF_BOUNDS' };
    }
    if (room.blockedSet.has(`${tx},${ty}`)) {
      return { accepted: false, code: 'BLOCKED_TILE' };
    }

    const current = room.positions.get(input.userId) ?? {
      tileX: room.template.defaultSpawn.tileX,
      tileY: room.template.defaultSpawn.tileY,
      zoneId: resolveZoneForTile(
        room.template,
        room.template.defaultSpawn.tileX,
        room.template.defaultSpawn.tileY,
      ),
      presence: 'online' as OfficePresenceState,
    };

    const chebyshevDist = Math.max(Math.abs(tx - current.tileX), Math.abs(ty - current.tileY));
    if (chebyshevDist > MAX_MOVE_STEP_TILES) {
      return { accepted: false, code: 'MAX_STEP_EXCEEDED' };
    }

    const zoneId = resolveZoneForTile(room.template, tx, ty);
    room.positions.set(input.userId, {
      tileX: tx,
      tileY: ty,
      zoneId,
      presence: current.presence === 'offline' ? 'online' : current.presence,
    });
    room.sequenceNumber += 1;

    return {
      accepted: true,
      code: 'OK',
      sequenceNumber: room.sequenceNumber,
      position: {
        userId: member.userId,
        displayName: member.displayName,
        role: member.role,
        avatarPresetId: member.avatarPresetId,
        tileX: tx,
        tileY: ty,
        zoneId,
        presence: room.positions.get(input.userId)?.presence ?? 'online',
      },
    };
  }

  getSnapshot(officeId: string): OfficeRoomSnapshot {
    const room = this.requireRoom(officeId);
    const participants: OfficeParticipantPosition[] = [];
    for (const member of room.members.values()) {
      if (member.revoked) continue;
      const pos = room.positions.get(member.userId);
      if (!pos) continue;
      participants.push({
        userId: member.userId,
        displayName: member.displayName,
        role: member.role,
        avatarPresetId: member.avatarPresetId,
        tileX: pos.tileX,
        tileY: pos.tileY,
        zoneId: pos.zoneId,
        presence: pos.presence,
      });
    }
    return {
      officeId: room.officeId,
      templateId: room.template.id,
      authorityEpoch: room.authorityEpoch,
      hostUserId: room.hostUserId,
      hostOnline: room.hostOnline,
      sequenceNumber: room.sequenceNumber,
      participants,
    };
  }

  getWriteMetrics(): {
    readonly durableMembershipWrites: number;
    readonly transientMovementDbWrites: number;
  } {
    return {
      durableMembershipWrites: this.durableMembershipWrites,
      transientMovementDbWrites: this.transientMovementDbWrites,
    };
  }

  private requireRoom(officeId: string): OfficeRoomState {
    const room = this.rooms.get(officeId);
    if (!room) {
      throw new ProblemException({
        type: 'urn:agentic:problem:office-not-found',
        title: `Office '${officeId}' not found`,
        status: 404,
        category: 'permanent',
        code: 'OFFICE_NOT_FOUND',
        retriable: false,
      });
    }
    return room;
  }
}

export interface RunningVirtualOfficeServer {
  readonly url: string;
  readonly io: SocketIoServer;
  readonly authority: VirtualOfficeAuthority;
  close(): Promise<void>;
}

/**
 * Starts an authoritative Socket.IO 4.8.4 multiplayer server bound to `127.0.0.1` (`P07-01`).
 */
export async function startVirtualOfficeRealtimeServer(options: {
  readonly authority: VirtualOfficeAuthority;
  readonly verifySessionToken: (
    token: string,
  ) => Promise<{ readonly userId: string } | null> | { readonly userId: string } | null;
  readonly port?: number;
}): Promise<RunningVirtualOfficeServer> {
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'virtual-office-socketio' }));
  });

  const io = new SocketIoServer(httpServer, {
    cors: {
      origin: ['http://127.0.0.1:3000', 'http://localhost:3000'],
      methods: ['GET', 'POST'],
    },
  });

  io.use(async (socket, next) => {
    const token =
      typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : '';
    const officeId =
      typeof socket.handshake.auth?.officeId === 'string' ? socket.handshake.auth.officeId : '';

    const verified = await options.verifySessionToken(token);
    if (
      !verified ||
      !officeId ||
      !options.authority.isAuthorizedMember(officeId, verified.userId)
    ) {
      next(new Error('OFFICE_ADMISSION_DENIED'));
      return;
    }

    socket.data.userId = verified.userId;
    socket.data.officeId = officeId;
    next();
  });

  // P07-01 MINOR-2: Immediately disconnect live sockets when a member is revoked
  const unsubscribeRevoke = options.authority.onMemberRevoked((revokedOfficeId, revokedUserId) => {
    for (const sock of io.sockets.sockets.values()) {
      if (sock.data.officeId === revokedOfficeId && sock.data.userId === revokedUserId) {
        sock.emit('office:revoked', { officeId: revokedOfficeId, userId: revokedUserId });
        sock.disconnect(true);
      }
    }
  });

  io.on('connection', (socket) => {
    const userId = String(socket.data.userId);
    const officeId = String(socket.data.officeId);
    void socket.join(officeId);
    void socket.join(`user:${officeId}:${userId}`);

    const initialSnapshot = options.authority.getSnapshot(officeId);
    if (initialSnapshot.hostUserId === userId) {
      const updated = options.authority.setHostOnline(officeId, true);
      io.to(officeId).emit('office:host_status', {
        officeId,
        hostOnline: true,
        authorityEpoch: updated.authorityEpoch,
        sequenceNumber: updated.sequenceNumber,
      });
    }

    const currentSnapshot = options.authority.getSnapshot(officeId);
    socket.emit('office:snapshot', currentSnapshot);
    socket.to(officeId).emit('office:snapshot', currentSnapshot);

    socket.on(
      'office:move',
      (
        payload: { readonly tileX?: number; readonly tileY?: number },
        ack?: (res: MoveValidationResult) => void,
      ) => {
        const result = options.authority.validateAndApplyMove({
          officeId,
          userId,
          targetTileX: Number(payload?.tileX),
          targetTileY: Number(payload?.tileY),
        });
        if (ack) ack(result);
        if (result.accepted && result.position) {
          io.to(officeId).emit('office:participant_moved', {
            officeId,
            sequenceNumber: result.sequenceNumber,
            participant: result.position,
          });
        }
      },
    );

    socket.on('office:request_snapshot', (ack?: (snap: OfficeRoomSnapshot) => void) => {
      if (!options.authority.isAuthorizedMember(officeId, userId)) {
        socket.disconnect(true);
        return;
      }
      const snap = options.authority.getSnapshot(officeId);
      if (ack) ack(snap);
      socket.emit('office:snapshot', snap);
    });

    socket.on('disconnect', () => {
      try {
        const snap = options.authority.getSnapshot(officeId);
        if (snap.hostUserId === userId) {
          const offlineSnap = options.authority.setHostOnline(officeId, false);
          io.to(officeId).emit('office:host_status', {
            officeId,
            hostOnline: false,
            authorityEpoch: offlineSnap.authorityEpoch,
            sequenceNumber: offlineSnap.sequenceNumber,
          });
        }
      } catch {
        // Office may have been removed during teardown
      }
    });
  });

  await new Promise<void>((resolve) =>
    httpServer.listen(options.port ?? 0, '127.0.0.1', () => resolve()),
  );
  const port = (httpServer.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    io,
    authority: options.authority,
    async close(): Promise<void> {
      unsubscribeRevoke();
      await new Promise<void>((resolve) => io.close(() => resolve()));
      if (httpServer.listening) {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    },
  };
}
