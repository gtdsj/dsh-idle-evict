/**
 * Configuration defaults and validation for dsh-idle-evict.
 *
 * `Config` is the schema DSH uses for the settings form. Its fields are
 * volatile so the Host can update a running plugin without a restart.
 * `normalizeConfig` remains the tolerant reader used at runtime, including
 * for plain config objects and old profiles that bypass schema validation.
 */

import Schema from '@deepseek-ai/schemastery';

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

/**
 * DSH settings schema. Every field is volatile so the official form can save
 * changes through configEditor without reloading the plugin. Keep the whole
 * field volatile; schemastery does not allow volatile descendants of a
 * volatile array.
 */
export const Config = Schema.object({
  enabled: Schema.boolean()
    .default(DEFAULT_CONFIG.enabled)
    .description('Enable idle-session eviction')
    .volatile(),
  idleTimeoutMs: Schema.number()
    .min(CONFIG_LIMITS.idleTimeoutMsMin)
    .default(DEFAULT_CONFIG.idleTimeoutMs)
    .description('Idle time in milliseconds before a top-level session is eligible')
    .volatile(),
  sweepIntervalMs: Schema.number()
    .min(CONFIG_LIMITS.sweepIntervalMsMin)
    .max(CONFIG_LIMITS.sweepIntervalMsMax)
    .default(DEFAULT_CONFIG.sweepIntervalMs)
    .description('Sweep interval in milliseconds')
    .volatile(),
  excludeSessionIds: Schema.array(Schema.string())
    .default([])
    .description('Session ids that must never be evicted')
    .volatile(),
  dryRun: Schema.boolean()
    .default(DEFAULT_CONFIG.dryRun)
    .description('Log eligible sessions without flushing or disposing them')
    .volatile(),
  logEvictions: Schema.boolean()
    .default(DEFAULT_CONFIG.logEvictions)
    .description('Log would-evict and evicted session messages')
    .volatile(),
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

/**
 * Read the current values behind a plain config object or the volatile
 * references (`{ get() }`) supplied by DSH's loader. Missing keys are left
 * out so normalizeConfig can apply its usual defaults.
 *
 * @param {unknown} input Plugin config (plain object or volatile refs).
 * @returns {unknown} A plain snapshot suitable for normalizeConfig.
 */
export function readConfigSnapshot(input) {
  if (input === undefined || input === null) return input;
  if (typeof input !== 'object' || Array.isArray(input)) return input;
  const snapshot = {};
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (!hasOwn(input, key)) continue;
    const value = input[key];
    snapshot[key] = value && typeof value.get === 'function' ? value.get() : value;
  }
  return snapshot;
}
