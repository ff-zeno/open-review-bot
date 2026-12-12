/**
 * Compatibility facade over `src/runners/`.
 * Keeps `runOmp`, `extractJsonObject`, `agentArgs`, `parseOmpJsonl`, and `AGENT_TOOLS` exported
 * while routing execution through the configured pluggable agent runner (`claude-code`, `omp`, `codex`, `antigravity`, `direct-api`).
 */
export {
  AGENT_TOOLS,
  agentArgs,
  extractJsonObject,
  parseOmpJsonl,
  runAgent,
  runAgent as runOmp,
  type AgentCall as OmpCall,
  type AgentRun as OmpRun,
  type AgentUsage as Usage,
} from "../runners/index.ts";
