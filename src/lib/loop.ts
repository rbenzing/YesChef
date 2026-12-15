// BouzéCode loop detection, adapted: it hashed whole tool batches; plugin hooks
// see one call at a time, so we keep a ring buffer of call hashes and detect
// repeating cycles of size 1..maxCycleSize over the recent window.
//
// A ring entry is "<scope>:<call hash>", and "#<result digest>" is added once the
// call has returned. The same call is only a repeat if it also returned the same
// thing: polling something that changes is not a loop.

const callOf = (entry: string): string => entry.split("#")[0]!;
const resultOf = (entry: string): string | undefined => entry.split("#")[1];

/** The same call, and the same result wherever both results are known. */
function repeats(a: string, b: string): boolean {
  if (callOf(a) !== callOf(b)) return false;
  const ra = resultOf(a), rb = resultOf(b);
  return ra === undefined || rb === undefined || ra === rb;
}

export interface LoopVerdict {
  looping: boolean;
  cycleSize: number;
  repeats: number;
}

/**
 * Detect whether appending `next` to `history` completes >= `repeatsToBlock`
 * consecutive repetitions of a cycle ending at the newest element.
 */
export function detectLoop(
  history: string[],
  next: string,
  maxCycleSize: number,
  repeatsToBlock: number
): LoopVerdict {
  const seq = [...history, next];
  for (let k = 1; k <= maxCycleSize; k++) {
    if (seq.length < k * repeatsToBlock) continue;
    const tail = seq.slice(-k * repeatsToBlock);
    let ok = true;
    for (let r = 1; r < repeatsToBlock && ok; r++) {
      for (let j = 0; j < k; j++) {
        if (!repeats(tail[j]!, tail[r * k + j]!)) { ok = false; break; }
      }
    }
    if (ok) {
      // a cycle of identical elements collapses to size 1; report the smallest k
      return { looping: true, cycleSize: k, repeats: repeatsToBlock };
    }
  }
  return { looping: false, cycleSize: 0, repeats: 0 };
}

/** How many contexts' windows the shared ring keeps. */
const MAX_CONTEXTS = 8;

/**
 * One ring holds every context's calls (the main conversation's and each
 * subagent's), each entry written "<scope>:<hash>". A cycle is only a cycle
 * within one context, so detection runs on that context's own calls: read in
 * one ring, a subagent's call between two of the parent's would hide the
 * parent's loop.
 */
export function ownCalls(history: string[], scope: string): string[] {
  return history.filter((h) => h.startsWith(`${scope}:`));
}

/**
 * Add a context's call to the ring. Each context keeps its own newest
 * `windowSize` calls, so parallel subagents cannot push each other's history
 * out; the ring as a whole keeps the newest windowSize × MAX_CONTEXTS.
 */
export function pushOwnCall(history: string[], scope: string, entry: string, windowSize: number): string[] {
  const next = [...history, entry];
  let surplus = ownCalls(next, scope).length - windowSize;
  const kept = surplus > 0 ? next.filter((h) => !(h.startsWith(`${scope}:`) && surplus-- > 0)) : next;
  const cap = windowSize * MAX_CONTEXTS;
  return kept.length > cap ? kept.slice(kept.length - cap) : kept;
}

/**
 * Record what a call returned on the entry pre-tool pushed for it. `fresh` says
 * whether that is news to this context: a call it had not made, or one that
 * answered differently this time.
 */
export function stampResult(history: string[], call: string, digest: string): { history: string[]; fresh: boolean } {
  const stamped = `${call}#${digest}`;
  const fresh = !history.includes(stamped);
  const at = history.lastIndexOf(call);
  if (at < 0) return { history, fresh };
  const next = [...history];
  next[at] = stamped;
  return { history: next, fresh };
}

export const LOOP_WARNING = (cycleSize: number, repeats: number) =>
  `[yeschef] LoopWarning: this exact tool call completes a cycle of ${cycleSize} call(s) repeated ${repeats}x with no new information. ` +
  `Stop and change approach: re-read the last error fully, state what you expected vs. what happened in your mise notes, ` +
  `then try a DIFFERENT tool or different inputs. Do not reissue the same call.`;
