/**
 * Helpers for the Cordis AgentRegistry seam used by dsh-idle-evict.
 *
 * The plugin intentionally does not import Cordis. It unwraps a traceable
 * service with the public `cordis.original` symbol and wraps `raw.start`,
 * preserving both the caller's receiver and the original method descriptor.
 */

export const ORIGINAL_SYMBOL = Symbol.for('cordis.original');

/**
 * Return the concrete service behind a Cordis traceable proxy.
 *
 * @template T
 * @param {T} agents `ctx.agents`, possibly a traceable proxy.
 * @returns {T} The unwrapped registry.
 */
export function unwrapRegistry(agents) {
  if (agents === null || agents === undefined) return agents;
  try {
    return agents[ORIGINAL_SYMBOL] ?? agents;
  } catch {
    return agents;
  }
}

/**
 * Wrap `raw.start` without changing its receiver semantics.
 *
 * `AgentRegistry.start` binds the agent's lifecycle to the caller's traceable
 * context through `this`, so the wrapper must be a normal function and must
 * apply the original method with the caller's `this` and original arguments.
 * `onHandle(result)` receives the resolved AgentHandle; a rejected start keeps
 * its original rejection reason.
 *
 * @param {object} raw The concrete AgentRegistry.
 * @param {(handle: unknown) => void} onHandle Called after start resolves while active.
 * @returns {{ wrappedStart: Function, originalStart: Function, hadOwnStart: boolean, restore: () => void }}
 */
export function wrapRegistryStart(raw, onHandle) {
  const originalStart = raw.start;
  const hadOwnStart = Object.prototype.hasOwnProperty.call(raw, 'start');
  let active = true;
  let restored = false;

  function wrappedStart() {
    const result = originalStart.apply(this, arguments);
    if (!active) return result;
    return Promise.resolve(result).then((handle) => {
      if (active) onHandle(handle);
      return handle;
    });
  }

  raw.start = wrappedStart;

  function restore() {
    if (restored) return;
    restored = true;
    active = false;
    if (raw.start === wrappedStart) {
      if (hadOwnStart) raw.start = originalStart;
      else delete raw.start;
    }
  }

  return { wrappedStart, originalStart, hadOwnStart, restore };
}
