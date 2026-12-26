/**
 * Configuration defaults and validation for dsh-idle-evict.
 *
 * Configuration is normalized once when the plugin loads. Invalid values
 * fall back to the documented defaults; unknown keys are ignored.
 */

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  idleTimeoutMs: 1_800_000,
  sweepIntervalMs: 60_000,
  excludeSessionIds: Object.freeze([]),
  dryRun: false,
  logEvictions: true,
});

export const CONFIG_LIMITS = Object.freeze({
  idleTimeoutMsMin: 1_000,
  sweepIntervalMsMin: 1_000,
  sweepIntervalMsMax: 3_600_000,
});

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

function defaultWarn(message) {
  if (typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn(`idle-evict: ${message}`);
  }
}

/**
 * Normalize a user-supplied configuration object.
 *
 * @param {unknown} input Raw config from the Cordis plugin row.
 * @param {(message: string) => void} [warn] Warning sink.
 * @returns {typeof DEFAULT_CONFIG & { excludeSessionIds: string[] }} Normalized config.
 */
export function normalizeConfig(input, warn = defaultWarn) {
  const result = {
    enabled: DEFAULT_CONFIG.enabled,
    idleTimeoutMs: DEFAULT_CONFIG.idleTimeoutMs,
    sweepIntervalMs: DEFAULT_CONFIG.sweepIntervalMs,
    excludeSessionIds: [],
    dryRun: DEFAULT_CONFIG.dryRun,
    logEvictions: DEFAULT_CONFIG.logEvictions,
  };

  const report = (message) => {
    try {
      warn(message);
    } catch {
      // A broken logging sink must never prevent the plugin from loading.
    }
  };

  if (input === undefined || input === null) return result;
  if (typeof input !== 'object' || Array.isArray(input)) {
    report('config must be an object; using defaults');
    return result;
  }

  if (hasOwn(input, 'enabled')) {
    if (typeof input.enabled === 'boolean') result.enabled = input.enabled;
    else report('config.enabled must be a boolean; using default true');
  }

  if (hasOwn(input, 'dryRun')) {
    if (typeof input.dryRun === 'boolean') result.dryRun = input.dryRun;
    else report('config.dryRun must be a boolean; using default false');
  }

  if (hasOwn(input, 'logEvictions')) {
    if (typeof input.logEvictions === 'boolean') result.logEvictions = input.logEvictions;
    else report('config.logEvictions must be a boolean; using default true');
  }

  if (hasOwn(input, 'idleTimeoutMs')) {
    const value = input.idleTimeoutMs;
    if (Number.isFinite(value) && value >= CONFIG_LIMITS.idleTimeoutMsMin) {
      result.idleTimeoutMs = value;
    } else {
      report(
        `config.idleTimeoutMs must be a finite number >= ${CONFIG_LIMITS.idleTimeoutMsMin}; using default ${DEFAULT_CONFIG.idleTimeoutMs}`,
      );
    }
  }

  if (hasOwn(input, 'sweepIntervalMs')) {
    const value = input.sweepIntervalMs;
    if (
      Number.isFinite(value) &&
      value >= CONFIG_LIMITS.sweepIntervalMsMin &&
      value <= CONFIG_LIMITS.sweepIntervalMsMax
    ) {
      result.sweepIntervalMs = value;
    } else {
      report(
        `config.sweepIntervalMs must be a finite number in [${CONFIG_LIMITS.sweepIntervalMsMin}, ${CONFIG_LIMITS.sweepIntervalMsMax}]; using default ${DEFAULT_CONFIG.sweepIntervalMs}`,
      );
    }
  }

  if (hasOwn(input, 'excludeSessionIds')) {
    if (!Array.isArray(input.excludeSessionIds)) {
      report('config.excludeSessionIds must be an array of strings; using default []');
    } else {
      const seen = new Set();
      let dropped = 0;
      for (const value of input.excludeSessionIds) {
        if (typeof value !== 'string' || value.length === 0) {
          dropped += 1;
          continue;
        }
        if (!seen.has(value)) {
          seen.add(value);
          result.excludeSessionIds.push(value);
        }
      }
      if (dropped > 0) {
        report(`config.excludeSessionIds dropped ${dropped} non-string or empty entr${dropped === 1 ? 'y' : 'ies'}`);
      }
    }
  }

  return result;
}
