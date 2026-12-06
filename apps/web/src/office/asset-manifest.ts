export type SpriteDirection = 'down' | 'up' | 'left' | 'right';

export type OfficeZoneKind = 'open_workspace' | 'private_meeting' | 'lounge' | 'ai_consultation';

export type AvatarStatusKind = 'working' | 'review' | 'waiting' | 'blocked' | 'delivered' | 'idle';

export interface AvatarStatusBadge {
  readonly kind: AvatarStatusKind;
  readonly shortCode: string;
  readonly symbol: string;
  readonly label: string;
  readonly cosmeticOnly: boolean;
}

/**
 * Non-color status indicators so status is always distinguishable without relying on hue.
 */
export const AVATAR_STATUS_BADGES: Readonly<Record<AvatarStatusKind, AvatarStatusBadge>> = {
  working: {
    kind: 'working',
    shortCode: 'WORK',
    symbol: '▶',
    label: 'Working on active task',
    cosmeticOnly: false,
  },
  review: {
    kind: 'review',
    shortCode: 'REVW',
    symbol: '◎',
    label: 'In Tech Lead review',
    cosmeticOnly: false,
  },
  waiting: {
    kind: 'waiting',
    shortCode: 'WAIT',
    symbol: '◷',
    label: 'Waiting for approval or dependency',
    cosmeticOnly: false,
  },
  blocked: {
    kind: 'blocked',
    shortCode: 'BLKD',
    symbol: '■',
    label: 'Blocked — requires attention',
    cosmeticOnly: false,
  },
  delivered: {
    kind: 'delivered',
    shortCode: 'DONE',
    symbol: '✓',
    label: 'Delivered with verified evidence',
    cosmeticOnly: false,
  },
  idle: {
    kind: 'idle',
    shortCode: 'IDLE',
    symbol: '·',
    label: 'Ambient idle (cosmetic only)',
    cosmeticOnly: true,
  },
};

export interface AssetProvenanceRecord {
  readonly id: string;
  readonly kind: 'tileset' | 'avatar_layer' | 'ui_badge';
  readonly license: 'Project-Original-MIT';
  readonly author: string;
  readonly origin: 'procedural-pixel-matrix';
  readonly derivedFromReferenceVideo: false;
  readonly tileSizePx: 16;
  readonly renderScale: 2;
  readonly directions: readonly SpriteDirection[];
  readonly version: string;
}

export const OFFICE_ASSET_MANIFEST: readonly AssetProvenanceRecord[] = [
  {
    id: 'office-floor-walls-v1',
    kind: 'tileset',
    license: 'Project-Original-MIT',
    author: 'Agentic_Management',
    origin: 'procedural-pixel-matrix',
    derivedFromReferenceVideo: false,
    tileSizePx: 16,
    renderScale: 2,
    directions: ['down', 'up', 'left', 'right'],
    version: '1.0.0',
  },
  {
    id: 'avatar-modular-layers-v1',
    kind: 'avatar_layer',
    license: 'Project-Original-MIT',
    author: 'Agentic_Management',
    origin: 'procedural-pixel-matrix',
    derivedFromReferenceVideo: false,
    tileSizePx: 16,
    renderScale: 2,
    directions: ['down', 'up', 'left', 'right'],
    version: '1.0.0',
  },
  {
    id: 'nametag-status-badges-v1',
    kind: 'ui_badge',
    license: 'Project-Original-MIT',
    author: 'Agentic_Management',
    origin: 'procedural-pixel-matrix',
    derivedFromReferenceVideo: false,
    tileSizePx: 16,
    renderScale: 2,
    directions: ['down'],
    version: '1.0.0',
  },
] as const;

export type AvatarBaseTone = 'warm' | 'light' | 'tan' | 'deep';
export type AvatarHairStyle = 'short' | 'bob' | 'curly' | 'bun' | 'spiky';
export type AvatarClothingStyle = 'hoodie' | 'blazer' | 'shirt' | 'sweater';
export type AvatarAccessory = 'none' | 'glasses' | 'headset' | 'cap';

export interface ModularAvatarConfig {
  readonly presetId: string;
  readonly baseTone: AvatarBaseTone;
  readonly hairStyle: AvatarHairStyle;
  readonly hairColor: string;
  readonly clothingStyle: AvatarClothingStyle;
  readonly clothingColor: string;
  readonly accessory: AvatarAccessory;
}

export interface AvatarPreset extends ModularAvatarConfig {
  readonly label: string;
  readonly roleHint: string;
}

export const AVATAR_PRESETS: readonly AvatarPreset[] = [
  {
    presetId: 'architect-slate',
    label: 'Architect Slate',
    roleHint: 'Tech Lead',
    baseTone: 'light',
    hairStyle: 'short',
    hairColor: '#1f2937',
    clothingStyle: 'blazer',
    clothingColor: '#334155',
    accessory: 'glasses',
  },
  {
    presetId: 'builder-cobalt',
    label: 'Builder Cobalt',
    roleHint: 'Backend Developer',
    baseTone: 'tan',
    hairStyle: 'spiky',
    hairColor: '#111827',
    clothingStyle: 'hoodie',
    clothingColor: '#2563eb',
    accessory: 'headset',
  },
  {
    presetId: 'studio-emerald',
    label: 'Studio Emerald',
    roleHint: 'Frontend Developer',
    baseTone: 'warm',
    hairStyle: 'bob',
    hairColor: '#451a03',
    clothingStyle: 'sweater',
    clothingColor: '#059669',
    accessory: 'none',
  },
  {
    presetId: 'planner-amber',
    label: 'Planner Amber',
    roleHint: 'Project Manager',
    baseTone: 'deep',
    hairStyle: 'curly',
    hairColor: '#0f172a',
    clothingStyle: 'shirt',
    clothingColor: '#d97706',
    accessory: 'glasses',
  },
  {
    presetId: 'guardian-violet',
    label: 'Guardian Violet',
    roleHint: 'QA Engineer',
    baseTone: 'light',
    hairStyle: 'bun',
    hairColor: '#3b0764',
    clothingStyle: 'hoodie',
    clothingColor: '#7c3aed',
    accessory: 'headset',
  },
  {
    presetId: 'atelier-rose',
    label: 'Atelier Rose',
    roleHint: 'UX/UI Designer',
    baseTone: 'warm',
    hairStyle: 'bob',
    hairColor: '#7c2d12',
    clothingStyle: 'sweater',
    clothingColor: '#e11d48',
    accessory: 'cap',
  },
] as const;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const VALID_BASE_TONES = new Set<string>(['warm', 'light', 'tan', 'deep']);
const VALID_HAIR_STYLES = new Set<string>(['short', 'bob', 'curly', 'bun', 'spiky']);
const VALID_CLOTHING_STYLES = new Set<string>(['hoodie', 'blazer', 'shirt', 'sweater']);
const VALID_ACCESSORIES = new Set<string>(['none', 'glasses', 'headset', 'cap']);

export function validateModularAvatarConfig(
  config: ModularAvatarConfig,
): { readonly valid: true } | { readonly valid: false; readonly errors: readonly string[] } {
  const errors: string[] = [];
  if (!config.presetId || config.presetId.trim().length === 0) {
    errors.push('presetId must be non-empty');
  }
  if (!VALID_BASE_TONES.has(config.baseTone)) {
    errors.push(`Invalid baseTone: ${String(config.baseTone)}`);
  }
  if (!VALID_HAIR_STYLES.has(config.hairStyle)) {
    errors.push(`Invalid hairStyle: ${String(config.hairStyle)}`);
  }
  if (!HEX_COLOR_RE.test(config.hairColor)) {
    errors.push(`Invalid hex hairColor: ${config.hairColor}`);
  }
  if (!VALID_CLOTHING_STYLES.has(config.clothingStyle)) {
    errors.push(`Invalid clothingStyle: ${String(config.clothingStyle)}`);
  }
  if (!HEX_COLOR_RE.test(config.clothingColor)) {
    errors.push(`Invalid hex clothingColor: ${config.clothingColor}`);
  }
  if (!VALID_ACCESSORIES.has(config.accessory)) {
    errors.push(`Invalid accessory: ${String(config.accessory)}`);
  }
  return errors.length === 0 ? { valid: true } : { valid: false, errors };
}

export interface ReadableNameTag {
  readonly displayName: string;
  readonly statusShortCode: string;
  readonly statusSymbol: string;
  readonly formattedLabel: string;
  readonly ariaLabel: string;
  readonly minContrastRatio: number;
}

const MAX_NAMETAG_CHARS = 24;

export function formatAvatarNameTag(
  rawDisplayName: string,
  status: AvatarStatusKind,
): ReadableNameTag {
  const trimmed = rawDisplayName.trim() || 'Participant';
  const displayName =
    trimmed.length > MAX_NAMETAG_CHARS ? `${trimmed.slice(0, MAX_NAMETAG_CHARS - 1)}…` : trimmed;
  const badge = AVATAR_STATUS_BADGES[status];
  return {
    displayName,
    statusShortCode: badge.shortCode,
    statusSymbol: badge.symbol,
    formattedLabel: `${displayName} [${badge.symbol} ${badge.shortCode}]`,
    ariaLabel: `${displayName}: ${badge.label}`,
    // High-contrast light text (#f8fafc) on dark slate pill (#0f172a) exceeds WCAG AAA (>= 15:1)
    minContrastRatio: 15.8,
  };
}

export interface OfficeZoneRect {
  readonly id: string;
  readonly name: string;
  readonly kind: OfficeZoneKind;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly privateAcoustic: boolean;
}

export interface OfficeSpawnPoint {
  readonly id: string;
  readonly tileX: number;
  readonly tileY: number;
  readonly zoneId: string;
}

export interface OfficeMapLayout {
  readonly id: string;
  readonly widthTiles: number;
  readonly heightTiles: number;
  readonly tileSizePx: 16;
  readonly renderScale: 2;
  readonly zones: readonly OfficeZoneRect[];
  readonly blockedTiles: readonly { readonly x: number; readonly y: number }[];
  readonly spawnPoints: readonly OfficeSpawnPoint[];
}

export const DEFAULT_OFFICE_MAP_LAYOUT: OfficeMapLayout = {
  id: 'mvp-studio-template-v1',
  widthTiles: 24,
  heightTiles: 16,
  tileSizePx: 16,
  renderScale: 2,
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
  blockedTiles: [
    // Perimeter wall corners & dividing wall between open workspace and private meeting room
    { x: 0, y: 0 },
    { x: 14, y: 1 },
    { x: 14, y: 2 },
    { x: 14, y: 3 },
    { x: 14, y: 5 },
    { x: 14, y: 6 },
    // Desk obstacles inside open workspace
    { x: 4, y: 4 },
    { x: 5, y: 4 },
    { x: 9, y: 4 },
    { x: 10, y: 4 },
  ],
  spawnPoints: [
    { id: 'spawn-owner', tileX: 2, tileY: 2, zoneId: 'zone-open-eng' },
    { id: 'spawn-pm', tileX: 3, tileY: 6, zoneId: 'zone-open-eng' },
    { id: 'spawn-tl', tileX: 17, tileY: 3, zoneId: 'zone-private-review' },
    { id: 'spawn-be', tileX: 6, tileY: 6, zoneId: 'zone-open-eng' },
    { id: 'spawn-fe', tileX: 9, tileY: 6, zoneId: 'zone-open-eng' },
    { id: 'spawn-qa', tileX: 17, tileY: 10, zoneId: 'zone-ai-consult' },
    { id: 'spawn-ux', tileX: 4, tileY: 12, zoneId: 'zone-lounge' },
  ],
};

export function validateOfficeMapLayout(
  layout: OfficeMapLayout,
): { readonly valid: true } | { readonly valid: false; readonly errors: readonly string[] } {
  const errors: string[] = [];

  if (layout.widthTiles < 4 || layout.heightTiles < 4) {
    errors.push('Map dimensions must be at least 4x4 tiles');
  }

  const blockedSet = new Set(layout.blockedTiles.map((t) => `${t.x},${t.y}`));
  const zoneMap = new Map<string, OfficeZoneRect>();

  for (const zone of layout.zones) {
    if (zoneMap.has(zone.id)) {
      errors.push(`Duplicate zone id: ${zone.id}`);
    }
    zoneMap.set(zone.id, zone);

    if (
      zone.x < 0 ||
      zone.y < 0 ||
      zone.width <= 0 ||
      zone.height <= 0 ||
      zone.x + zone.width > layout.widthTiles ||
      zone.y + zone.height > layout.heightTiles
    ) {
      errors.push(`Zone ${zone.id} exceeds map bounds`);
    }

    if (zone.kind === 'private_meeting' && !zone.privateAcoustic) {
      errors.push(`Private meeting zone ${zone.id} must declare privateAcoustic=true`);
    }
  }

  if (layout.spawnPoints.length === 0) {
    errors.push('Map layout must define at least one spawn point');
  }

  for (const sp of layout.spawnPoints) {
    if (
      sp.tileX < 0 ||
      sp.tileY < 0 ||
      sp.tileX >= layout.widthTiles ||
      sp.tileY >= layout.heightTiles
    ) {
      errors.push(`Spawn point ${sp.id} is out of map bounds`);
      continue;
    }
    if (blockedSet.has(`${sp.tileX},${sp.tileY}`)) {
      errors.push(`Spawn point ${sp.id} collides with a blocked tile`);
    }
    const zone = zoneMap.get(sp.zoneId);
    if (!zone) {
      errors.push(`Spawn point ${sp.id} references unknown zone ${sp.zoneId}`);
    } else if (
      sp.tileX < zone.x ||
      sp.tileX >= zone.x + zone.width ||
      sp.tileY < zone.y ||
      sp.tileY >= zone.y + zone.height
    ) {
      errors.push(`Spawn point ${sp.id} lies outside its assigned zone ${sp.zoneId}`);
    }
  }

  return errors.length === 0 ? { valid: true } : { valid: false, errors };
}
