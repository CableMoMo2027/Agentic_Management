# MVP scope

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 053, 054, 055, 056, 057, 004, 005, 026, 023, 042. See [Decision Log](../../docs/decisions/decision-log.md).

## Required at MVP release
| Area | Scope |
|---|---|
| AI team | PM, Tech Lead, UX/UI, Frontend, Backend, QA; on-demand logical roles |
| Engineering | New and existing full-stack web, codebase discovery, bug fixes, features, bounded refactoring, tests and reviewed delivery |
| Runtime | Native OpenAI, Anthropic, Google Gemini, OpenRouter, compatible local endpoint; Codex, Claude Code, Gemini CLI, OpenCode |
| AI Management | Real-state office, engineering panels, authorized editor/diff/terminal, task status and approval |
| Human office | Invitations, persistent membership, movement/presence, text/DM, spatial voice/private rooms, screen sharing, limited avatars, templates, invited AI text/voice |
| Deployment | Cloud office-only, local, hybrid; all AI execution on authorized local runner; secure remote access and selective sync |
| Quality | Security, privacy, recovery, reproducible installation and mandatory review/evidence |

## Later scope / not promised in MVP
Full human Office Editor, custom asset imports, advanced avatar features, whiteboard/file sharing, advanced recording/summary automation; mobile/desktop/standalone CLI generation; custom specialists beyond core team; enhanced gVisor/VM unless validated. Long-term meeting summaries and editor remain commitments, not removed. Exact AI-office customization depth and notification details need task-level scoping (034,029). Supported framework and OS matrix must be agreed before release. No arbitrary provider compatibility or multi-runner distributed execution.
