// SubagentStart/SubagentStop: brigade activity counters for the statusline & report.
import { readHookInput, emitNothing, loadState, saveState, loadConfig, logEvent, markSubagent, contextScope } from "../lib/core.js";

const input = readHookInput();
const cwd = input.cwd ?? process.cwd();
const sessionId = input.session_id ?? "unknown";

// Claude Code also fires SubagentStop with no agent type about a second after each
// main-turn stop, with no SubagentStart before it: something internal to the turn,
// not a delegation. Counting it reported a brigade run per turn, pulled the active
// count down under a real running agent, and reset the stall counter on no progress.
const agent = input.agent_type ?? input.subagent_type;
if (!agent) emitNothing();

try {
  const starting = (input.hook_event_name ?? "") === "SubagentStart";
  // Which subagents are running is kept as marker files, not in the session state:
  // see markSubagent. Without an agent_id there is nothing to name the marker by.
  if (typeof input.agent_id === "string" && input.agent_id) markSubagent(cwd, sessionId, input.agent_id, starting, String(agent));
  if (!starting) {
    const state = loadState(cwd, sessionId);
    state.brigade.finished += 1;
    delete state.agentStall[contextScope(input)];   // its stall meter ends with it
    state.progresslessCalls = 0; // a finished delegation is progress
    state.paralysisTripped = false; // …and progress un-trips paralysis (as post-tool does), re-arming the stop guard
    saveState(cwd, sessionId, state);
  }
  if (loadConfig(cwd).telemetry.enabled) {
    logEvent(cwd, sessionId, (input.hook_event_name ?? "subagent").toLowerCase(), { agent });
  }
} catch { /* counters only */ }
emitNothing();
