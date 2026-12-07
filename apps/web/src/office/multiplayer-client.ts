import { io, type Socket } from 'socket.io-client';
import { AVATAR_PRESETS, DEFAULT_OFFICE_MAP_LAYOUT } from './asset-manifest.js';
import type { OfficeFrameStateStore } from './frame-state.js';

export interface MultiplayerParticipant {
  readonly userId: string;
  readonly displayName: string;
  readonly role: 'host' | 'member' | 'guest';
  readonly avatarPresetId: string;
  readonly tileX: number;
  readonly tileY: number;
  readonly zoneId: string | null;
  readonly presence: 'online' | 'away' | 'dnd' | 'offline';
}

export interface MultiplayerSnapshot {
  readonly officeId: string;
  readonly templateId: string;
  readonly authorityEpoch: number;
  readonly hostUserId: string;
  readonly hostOnline: boolean;
  readonly sequenceNumber: number;
  readonly participants: readonly MultiplayerParticipant[];
}

export interface MultiplayerMoveAck {
  readonly accepted: boolean;
  readonly code: string;
  readonly position?: MultiplayerParticipant;
}

export interface OfficeMultiplayerClient {
  readonly socket: Socket;
  getLastSnapshot(): MultiplayerSnapshot | null;
  moveTo(tileX: number, tileY: number): Promise<MultiplayerMoveAck>;
  requestSnapshot(): Promise<MultiplayerSnapshot>;
  disconnect(): void;
}

/**
 * Browser-safe Socket.IO multiplayer client (`P07-01`) that feeds authoritative participant
 * positions directly into the isolated non-authoritative `OfficeFrameStateStore` (0 React churn).
 */
export function connectOfficeMultiplayerClient(options: {
  readonly serverUrl: string;
  readonly officeId: string;
  readonly token: string;
  readonly frameStore?: OfficeFrameStateStore;
  readonly onHostStatusChange?: (hostOnline: boolean) => void;
}): OfficeMultiplayerClient {
  let lastSnapshot: MultiplayerSnapshot | null = null;
  const tilePx = DEFAULT_OFFICE_MAP_LAYOUT.tileSizePx * DEFAULT_OFFICE_MAP_LAYOUT.renderScale;

  const syncParticipantToFrame = (p: MultiplayerParticipant) => {
    if (!options.frameStore) return;
    const preset =
      AVATAR_PRESETS.find((item) => item.presetId === p.avatarPresetId) ?? AVATAR_PRESETS[0];
    if (!preset) return;
    options.frameStore.upsertEntity({
      entityId: `human-${p.userId}`,
      displayName: p.displayName,
      avatar: preset,
      status: p.presence === 'offline' ? 'waiting' : 'idle',
      x: (p.tileX + 0.5) * tilePx,
      y: (p.tileY + 0.5) * tilePx,
    });
  };

  const socket = io(options.serverUrl, {
    auth: {
      token: options.token,
      officeId: options.officeId,
    },
    transports: ['websocket'],
    reconnection: true,
  });

  socket.on('office:snapshot', (snap: MultiplayerSnapshot) => {
    lastSnapshot = snap;
    for (const p of snap.participants) {
      syncParticipantToFrame(p);
    }
    options.onHostStatusChange?.(snap.hostOnline);
  });

  socket.on(
    'office:participant_moved',
    (payload: {
      readonly sequenceNumber: number;
      readonly participant: MultiplayerParticipant;
    }) => {
      syncParticipantToFrame(payload.participant);
      if (lastSnapshot) {
        const others = lastSnapshot.participants.filter(
          (p) => p.userId !== payload.participant.userId,
        );
        lastSnapshot = {
          ...lastSnapshot,
          sequenceNumber: payload.sequenceNumber,
          participants: [...others, payload.participant],
        };
      }
    },
  );

  socket.on(
    'office:host_status',
    (payload: { readonly hostOnline: boolean; readonly sequenceNumber: number }) => {
      if (lastSnapshot) {
        lastSnapshot = {
          ...lastSnapshot,
          hostOnline: payload.hostOnline,
          sequenceNumber: payload.sequenceNumber,
        };
      }
      options.onHostStatusChange?.(payload.hostOnline);
    },
  );

  return {
    socket,
    getLastSnapshot: () => lastSnapshot,
    moveTo(tileX: number, tileY: number): Promise<MultiplayerMoveAck> {
      return new Promise((resolve) => {
        socket.emit('office:move', { tileX, tileY }, (ack: MultiplayerMoveAck) => resolve(ack));
      });
    },
    requestSnapshot(): Promise<MultiplayerSnapshot> {
      return new Promise((resolve) => {
        socket.emit('office:request_snapshot', (snap: MultiplayerSnapshot) => {
          lastSnapshot = snap;
          resolve(snap);
        });
      });
    },
    disconnect() {
      socket.disconnect();
    },
  };
}
