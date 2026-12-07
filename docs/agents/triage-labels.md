# Triage Labels

Canonical triage roles and T4 label groups for `CableMoMo2027/Agentic_Management`.

## Triage roles (canonical five)

| Role | Label | Meaning |
|---|---|---|
| Needs triage | `needs-triage` | Newly opened; not yet reviewed or scoped |
| Ready | `ready` | Scoped and ready for implementation |
| Blocked | `blocked` | Waiting on an external decision, dependency, or prerequisite |
| In progress | `in-progress` | Actively being implemented |
| Won't fix | `wontfix` | Explicitly declined with stated reason |

## T4 label groups

- **Component** — one per issue: `web`, `api`, `runner`, `database`, `contracts`, `infra`, `ci`, `docs` (which part of the codebase owns it).
- **Type** — one or more: `Bug`, `tech-debt`, `security`, `Optimization`, `Cleanup`, `Feature`, `Test`.
- **Severity** — one per Bug/Security: `critical`, `Major`, `Minor`.
- **Lifecycle** — `Latent` (exists in code, not yet manifested), `Dormant` (real but deprioritised).

## Conventions

- Every issue has ≥1 triage-state label and exactly one component label.
- **`security` issues must carry `critical` or `Major`** — a `Minor` security label is not valid.
- A `Latent` bug that activates is upgraded to a full `Bug` issue with severity.
- Component labels listed on the `- **Component**` line above are parsed by `.github/opencode/config.json` (`setup-opencode.sh`) for automated issue triage.
