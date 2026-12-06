# Permissions and trust

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 004-C, 010, 012, 021, 028, 049, 050. See [Decision Log](../../docs/decisions/decision-log.md).

Confirmed office roles Owner/Admin/Member/Guest plus custom roles; guest conditional. Separate office and project roles, host and runner authority. Proposed conservative matrix (not final defaults):

| Operation | Office owner/admin | Office member/guest | Project grant + device consent |
|---|---|---|---|
| Join office | valid membership | valid membership/invite | not sufficient alone |
| Invite/manage rooms/layout | delegated scoped permission | deny unless delegated | not sufficient |
| Speak/share screen | room/media grant | room/media grant | not sufficient |
| Read project/task/diff | separate project grant | separate project grant | scoped read |
| Edit files/run terminal | separate project grant | deny absent explicit grant | scoped edit/execute + policy |
| Approve high-risk action | separate approver grant | deny absent grant | action/revision/expiry bound |
| Transfer host/runner | explicit authority + consenting device | deny absent grant | separate transfer authority |

Every decision checks authenticated identity, issuer/audience/expiry, current scoped membership, resource, action, device and approval; least privilege default. Cloud/local sessions independent, explicit account linking. Offline revocation cannot be instantaneous; bounded grants and pause if authorization cannot be verified. Exact roles, guest and MFA/login methods, pairing and grant TTL pending.
