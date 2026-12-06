# Mandatory completed-delivery checklist

All unchecked until actual evidence. Applies to platform and project tasks as appropriate; no self-approval.

- [ ] Scope, requirement and acceptance criteria linked to decision and task IDs.
- [ ] Integrated revision and immutable artifact/diff digest captured; unrelated user edits preserved.
- [ ] Actual required build, strict typecheck, lint, tests, security and regression evidence; failures/skips recorded.
- [ ] QA evidence tied to same revision; no mock substitute or fake tests.
- [ ] Independent Tech Lead (not author) inspected source/diff, architecture, security, maintainability, performance and findings; approvals match revision and evidence digest.
- [ ] All required human action approvals valid/current; no unresolved known critical/high security findings or release-blocking bugs at release.
- [ ] Current permissions and runner lease verified; cancellation/uncertain effects reconciled.
- [ ] Delivery manifest, usage, limitations and checkpoint updated in PROGRESS.md.

If independent reviewer unavailable or any mandatory evidence missing: NEEDS_REVIEW/BLOCKED. Owner can inspect partial output without marking complete. Changed revision invalidates affected review/QA/approval. No protected merge/deploy without applicable Owner authorization.
