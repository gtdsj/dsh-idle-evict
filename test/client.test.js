import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DEFAULT_CONFIG } from '../lib/config.js';

function loadClient() {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  let definition;
  // Evaluate in this realm so arrays/objects compare normally with deepEqual.
  new Function('window', source)({
    __ModuleLoader__: {
      load(value) {
        definition = value;
      },
    },
  });
  assert.ok(definition, 'client.js should register itself with the module loader');
  assert.equal(definition.id, 'dsh-idle-evict');

  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props, children };
    },
    useEffect() {},
    useRef() {},
    useState() {},
  };
  const plugin = definition.factory((id) => {
    assert.equal(id, 'react');
    return fakeReact;
  });
  return { definition, plugin, source };
}

test('package manifest exposes the client module and row settings entry', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.exports['./client'], './client.js');
  assert.ok(pkg.files.includes('client.js'));
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.dsh.client.immediately, true);
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'));
  assert.equal(fs.existsSync(new URL('../client.js', import.meta.url)), true);
});

test('client registers locale and a keyed plugins.row.config page inside effects', () => {
  const { plugin } = loadClient();
  const calls = [];
  const ctx = {
    locale: {
      register(namespace, dictionaries) {
        calls.push({ type: 'locale', namespace, dictionaries });
        return () => {};
      },
    },
    slots: {
      inject(name, callback) {
        calls.push({ type: 'inject', name });
        return callback();
      },
      register(meta, component) {
        calls.push({ type: 'slot', meta, component });
        return () => {};
      },
    },
    effect(callback, label) {
      calls.push({ type: 'effect', label });
      return callback();
    },
  };

  plugin.apply(ctx);
  assert.deepEqual(plugin.inject, ['slots', 'locale']);
  assert.equal(calls.filter((call) => call.type === 'effect').length, 2);
  const effects = calls.filter((call) => call.type === 'effect');
  const locale = calls.find((call) => call.type === 'locale');
  assert.equal(effects[0].label, 'dsh-idle-evict: settings dictionaries');
  assert.equal(effects[1].label, 'dsh-idle-evict: settings page');
  assert.equal(locale.namespace, 'idleEvict');
  assert.equal(locale.dictionaries.en.enabled, 'Enable idle session eviction');
  assert.equal(locale.dictionaries.zh.enabled, '启用空闲会话回收');

  const inject = calls.find((call) => call.type === 'inject');
  assert.equal(inject.name, 'plugins.row.config');
  const slot = calls.find((call) => call.type === 'slot');
  assert.deepEqual(slot.meta, {
    name: 'plugins.row.config',
    key: 'dsh-idle-evict#idle-evict',
    locale: 'idleEvict',
  });
  assert.equal(typeof slot.component, 'function');
  assert.equal(slot.component({ view: 'summary' }), 'Dispose idle top-level sessions after their work is saved.');
});

test('the module loader wrapper declares a scoped stylesheet without injecting DOM', () => {
  const { definition } = loadClient();
  const meta = definition.meta();
  const file = meta.stylesheets['src/client/idle-evict-settings.css'];
  assert.equal(typeof file.text, 'function');
  assert.match(file.text(), /var\(--dsw-alias-label-primary\)/);
  assert.match(file.text(), /^\.ie-root/m);
});

test('client defaults match the Host configuration defaults', () => {
  const { plugin } = loadClient();
  const { DEFAULTS, draftFromValue } = plugin._internals;
  assert.deepEqual(DEFAULTS, { ...DEFAULT_CONFIG, excludeSessionIds: [] });
  assert.deepEqual(draftFromValue(undefined), {
    enabled: true,
    idleTimeoutMs: '1800000',
    sweepIntervalMs: '60000',
    excludeSessionIds: '',
    dryRun: false,
    logEvictions: true,
  });
});

test('draft conversion normalizes data and the exclude textarea accepts commas and newlines', () => {
  const { plugin } = loadClient();
  const { draftFromValue, baselineValues, splitExcludedIds, parseDraft } = plugin._internals;
  assert.deepEqual(splitExcludedIds(' alpha, beta\n\ngamma, alpha '), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(splitExcludedIds(null), []);

  const snapshot = {
    enabled: false,
    idleTimeoutMs: 5_000,
    sweepIntervalMs: 120_000,
    excludeSessionIds: ['a', 'b'],
    dryRun: true,
    logEvictions: false,
  };
  assert.deepEqual(baselineValues(snapshot), snapshot);
  assert.deepEqual(baselineValues({ enabled: 'bad', idleTimeoutMs: 'bad' }), {
    enabled: true,
    idleTimeoutMs: 1_800_000,
    sweepIntervalMs: 60_000,
    excludeSessionIds: [],
    dryRun: false,
    logEvictions: true,
  });
  assert.deepEqual(draftFromValue(snapshot), {
    enabled: false,
    idleTimeoutMs: '5000',
    sweepIntervalMs: '120000',
    excludeSessionIds: 'a\nb',
    dryRun: true,
    logEvictions: false,
  });
  assert.deepEqual(parseDraft(draftFromValue(snapshot)).values, snapshot);
});

test('client validation mirrors the Host bounds and allows blank numeric defaults', () => {
  const { plugin } = loadClient();
  const { draftFromValue, parseDraft } = plugin._internals;
  const valid = draftFromValue({});
  valid.idleTimeoutMs = '1000';
  valid.sweepIntervalMs = '3600000';
  assert.deepEqual(parseDraft(valid).errors, {});
  assert.deepEqual(parseDraft(valid).values, {
    enabled: true,
    idleTimeoutMs: 1_000,
    sweepIntervalMs: 3_600_000,
    excludeSessionIds: [],
    dryRun: false,
    logEvictions: true,
  });

  for (const value of ['999', '0', '-1', 'abc', 'Infinity']) {
    const { errors } = parseDraft({ ...valid, idleTimeoutMs: value, sweepIntervalMs: value });
    assert.equal(errors.idleTimeoutMs, 'invalidIdleTimeout', `idle value ${value}`);
    assert.equal(errors.sweepIntervalMs, 'invalidSweepInterval', `sweep value ${value}`);
  }
  assert.equal(parseDraft({ ...valid, sweepIntervalMs: '3600001' }).errors.sweepIntervalMs, 'invalidSweepInterval');

  const blank = parseDraft({ ...valid, idleTimeoutMs: '  ', sweepIntervalMs: '' });
  assert.deepEqual(blank.errors, {});
  assert.equal(blank.values.idleTimeoutMs, 1_800_000);
  assert.equal(blank.values.sweepIntervalMs, 60_000);
});

test('Save builds minimal set/unset operations and ignores invalid drafts', () => {
  const { plugin } = loadClient();
  const { draftFromValue, buildMutateOps } = plugin._internals;
  const initial = {
    enabled: true,
    idleTimeoutMs: 1_800_000,
    sweepIntervalMs: 60_000,
    excludeSessionIds: [],
    dryRun: false,
    logEvictions: true,
  };
  assert.deepEqual(buildMutateOps(draftFromValue(initial), initial), []);

  const changed = {
    ...draftFromValue(initial),
    enabled: false,
    idleTimeoutMs: '5000',
    sweepIntervalMs: '120000',
    excludeSessionIds: ' one, two\nthree ',
    dryRun: true,
    logEvictions: false,
  };
  const ops = buildMutateOps(changed, initial);
  const byPath = Object.fromEntries(ops.map((op) => [op.path[0], op]));
  assert.equal(ops.length, 6);
  assert.deepEqual(byPath.enabled, { op: 'set', path: ['enabled'], value: false });
  assert.deepEqual(byPath.idleTimeoutMs, { op: 'set', path: ['idleTimeoutMs'], value: 5000 });
  assert.deepEqual(byPath.sweepIntervalMs, { op: 'set', path: ['sweepIntervalMs'], value: 120000 });
  assert.deepEqual(byPath.excludeSessionIds, {
    op: 'set',
    path: ['excludeSessionIds'],
    value: ['one', 'two', 'three'],
  });
  assert.deepEqual(byPath.dryRun, { op: 'set', path: ['dryRun'], value: true });
  assert.deepEqual(byPath.logEvictions, { op: 'set', path: ['logEvictions'], value: false });

  const custom = { ...initial, idleTimeoutMs: 5000, sweepIntervalMs: 120_000 };
  const cleared = { ...draftFromValue(custom), idleTimeoutMs: '  ', sweepIntervalMs: '' };
  const unset = buildMutateOps(cleared, custom);
  assert.deepEqual(unset, [
    { op: 'unset', path: ['idleTimeoutMs'] },
    { op: 'unset', path: ['sweepIntervalMs'] },
  ]);

  assert.deepEqual(buildMutateOps({ ...changed, idleTimeoutMs: '10' }, initial), []);
});

test('English and Chinese dictionaries are complete and interpolation is safe', () => {
  const { plugin } = loadClient();
  const { dictionaries, fallbackTranslate, draftFromValue, parseDraft } = plugin._internals;
  const enKeys = Object.keys(dictionaries.en).sort();
  const zhKeys = Object.keys(dictionaries.zh).sort();
  assert.deepEqual(zhKeys, enKeys);
  for (const key of enKeys) {
    assert.ok(dictionaries.en[key].length > 0, key);
    assert.ok(dictionaries.zh[key].length > 0, key);
  }
  for (const field of ['enabled', 'idleTimeoutMs', 'sweepIntervalMs', 'excludeSessionIds', 'dryRun', 'logEvictions']) {
    assert.ok(Object.hasOwn(dictionaries.en, field), field);
    const hint =
      field === 'idleTimeoutMs' ? 'idleTimeoutHint' : field === 'sweepIntervalMs' ? 'sweepIntervalHint' : `${field}Hint`;
    assert.ok(Object.hasOwn(dictionaries.en, hint), hint);
    assert.ok(Object.hasOwn(dictionaries.zh, hint), hint);
  }
  assert.equal(fallbackTranslate('saveFailed', { message: 'disk full' }), 'Could not save settings: disk full');
  assert.equal(fallbackTranslate('saveFailed', { message: '$&' }), 'Could not save settings: $&');
  for (const error of Object.values(parseDraft({ ...draftFromValue({}), idleTimeoutMs: 'bad', sweepIntervalMs: 'bad' }).errors)) {
    assert.ok(Object.hasOwn(dictionaries.en, error), error);
    assert.ok(dictionaries.zh[error], error);
  }
});
