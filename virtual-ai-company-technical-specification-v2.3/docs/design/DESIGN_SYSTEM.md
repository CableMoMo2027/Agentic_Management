# Design system

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 030, 031, 032, 033, 035, 036, 045. See [Decision Log](../../docs/decisions/decision-log.md).

Tailwind CSS + shadcn/ui with owned components; Zustand for UI selections, TanStack Query for scoped server cache, Phaser for frame state. Clear identity/workspace-scoped caches when switching or signing out. Reconcile real-time events against authority. Do not put frame-by-frame world updates into React global state.

Proposed primitives: button, input, dialog, tabs, menu, accessible status, data table, split pane, command palette, approval card, offline banner, code/terminal panel. Token categories: color surfaces/text/status, type scale, spacing, borders, focus, radius and motion; exact values pending. Document empty/loading/error/blocked/permission-denied states; keyboard focus restoration, touch targets and reduced motion. Test interaction via Playwright plus manual accessibility checks. Additional libraries not selected.
