# Pixel-art and avatar guidelines

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 030, 031, 032, 034, 039. See [Decision Log](../../docs/decisions/decision-log.md).

Confirmed coherent top-down pixel world, modular avatar creator/presets and visible user name tags. Real state-driven animations + cosmetic ambient behavior clearly distinguished. Phaser client renderer shared by both pages. AI layout adaptable by departments, independent of role identity and permissions.

Proposed asset convention: layered base/body/hair/clothing/accessories, reusable sprite atlas, tilemap collision and zone metadata, consistent directions/scale. Do not infer production assets or ownership from the reference video; use licensed/original assets and asset manifest. Actual state events map to working/review/waiting/blocked/delivered; ambient idle never implies real work. Name tags readable, non-color status, reduced-motion toggle. Validate spawn/collision/navigation/acoustic zones before publish. Exact sprite sizes, palettes, frames, tile format, asset licensing and layout algorithm pending.
