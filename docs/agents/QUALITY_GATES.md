# Mandatory Tech Lead quality gates

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 006, 011, 012, 019, 054, 058, 059. See [Decision Log](../../docs/decisions/decision-log.md).

## Non-negotiable
No task/project is delivered as completed until Tech Lead approves the actual integrated source/diff against applicable quality requirements. QA evidence is necessary where applicable but never replaces review. All control modes retain this rule. Required human approvals remain separate. Owner may inspect unfinished work without treating it as delivered.

## Proposed gate sequence
1. Requirement baseline + acceptance tests scoped to task and risk.
2. Developer implementation, actual diff and applicable build/lint/type/test/security checks.
3. QA verifies requirements, behavior, regression and evidence; record failures/skips.
4. Tech Lead reads actual changed code and integrated revision; assess correctness, architecture, maintainability, security, performance, regression, docs and test adequacy.
5. If changes requested: structured findings (severity, file/line, evidence, expected correction), assign remediation, rerun tests and review. Bounded retry then escalate; no infinite loop.
6. Approve only reviewed revision + evidence digest; invalidate on material changes. Apply human approval before protected merge/deployment as required. Verify final integrated state; any material merge change triggers new review.
7. Delivery report: commit/diff, runnable instructions, actual test commands/results, review identity and findings/resolution, approvals, known limitations and artifact paths.

Mandatory independence (065): reviewer must not be the author of the reviewed change. Block completed delivery if unavailable; thresholds, retry limit and signing protocol remain open. Mandatory checks unavailable means blocked, never fake green. No unresolved known critical/high security findings or release blockers at MVP release; this is not a guarantee of absence of unknown vulnerabilities. Platform tools do not impose a universal test stack on user projects.

## V2.0 detailed specifications
- [TRANSITION_GUARDS](../specifications/TRANSITION_GUARDS.md)
The linked V2.0 design supersedes earlier conflicting proposals, not confirmed owner decisions.
