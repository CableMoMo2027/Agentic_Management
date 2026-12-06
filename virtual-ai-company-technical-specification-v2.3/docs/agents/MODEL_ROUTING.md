# Model routing

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 007, 007-A, 007-B, 008, 047, 055. See [Decision Log](../../docs/decisions/decision-log.md).

## Confirmed capabilities
External AI APIs, local LLM, multi-provider, per-agent model selection, smart routing, manual override, BYOK, automatic detection where provider supports it. Native runtime: OpenAI, Anthropic, Google Gemini, OpenRouter, configurable compatible local endpoint (e.g. Ollama/LM Studio where validated). No automatic external fallback or mandatory gateway.

## Proposed router sequence
Resolve authorized provider/model candidates; filter privacy, capability (tools, streaming, structured output, context), budget and reachability; honor explicit override or report unsupported; select based on task requirements and configurable score; record reason, token/cost estimate and actual usage where available. On error retry only within policy, then choose an explicitly allowed fallback or block. Local-only means no external inference fallback. Distinguish local execution from remote model data processing.

Model adapter contract candidate: discoverModels, capabilities, stream/generate, cancel, normalizeUsage/errors. Credentials via protected local storage; never log. Validate structured outputs and tool calls. Exact models, auth eligibility, token pricing, discovery/routing algorithm, quotas, and compatibility tests pending.
