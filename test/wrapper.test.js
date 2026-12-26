import test from 'node:test';
import assert from 'node:assert/strict';
import { ORIGINAL_SYMBOL, unwrapRegistry, wrapRegistryStart } from '../lib/registry.js';

test('unwrapRegistry returns the cordis.original target when present', () => {
  const raw = { start() {} };
  const proxy = { [ORIGINAL_SYMBOL]: raw };
  assert.equal(unwrapRegistry(proxy), raw);
  assert.equal(unwrapRegistry(raw), raw);
  assert.equal(unwrapRegistry(null), null);
  assert.equal(unwrapRegistry(undefined), undefined);
});

test('unwrapRegistry survives a throwing original-symbol getter', () => {
  const proxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === ORIGINAL_SYMBOL) throw new Error('boom');
        return undefined;
      },
    },
  );
  assert.equal(unwrapRegistry(proxy), proxy);
});

test('wrapper preserves receiver, arguments, and the resolved handle', async () => {
  const seen = [];
  const handle = { agent: { id: 's1' }, dispose: async () => {} };
  const original = function (...args) {
    seen.push({ receiver: this, args });
    return Promise.resolve(handle);
  };
  const raw = { start: original };
  const tracked = [];
  const wrapper = wrapRegistryStart(raw, (value) => tracked.push(value));
  assert.notEqual(raw.start, original);
  assert.equal(wrapper.originalStart, original);
  assert.equal(wrapper.hadOwnStart, true);

  const caller = { start: raw.start, marker: 'caller-receiver' };
  const descriptor = { target: { name: 'fake' } };
  const request = { kind: 'resume', resumeSessionId: 's1' };
  const result = await caller.start(descriptor, request);
  assert.equal(result, handle);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].receiver, caller);
  assert.equal(seen[0].args[0], descriptor);
  assert.equal(seen[0].args[1], request);
  assert.deepEqual(tracked, [handle]);
});

test('wrapper passes through synchronous throws unchanged and does not track', () => {
  const boom = new Error('sync start failure');
  const raw = {
    start() {
      throw boom;
    },
  };
  let trackCalls = 0;
  wrapRegistryStart(raw, () => {
    trackCalls += 1;
  });
  assert.throws(
    () => raw.start({ target: {} }, {}),
    (error) => error === boom,
  );
  assert.equal(trackCalls, 0);
});

test('wrapper preserves asynchronous rejection and does not track', async () => {
  const boom = new Error('async start failure');
  const raw = { start: () => Promise.reject(boom) };
  let trackCalls = 0;
  wrapRegistryStart(raw, () => {
    trackCalls += 1;
  });
  await assert.rejects(
    raw.start({ target: {} }, {}),
    (error) => error === boom,
  );
  assert.equal(trackCalls, 0);
});

test('restore deletes an own wrapper when start was inherited from the prototype', () => {
  const original = function originalStart() {
    return Promise.resolve('ok');
  };
  const proto = { start: original };
  const raw = Object.create(proto);
  const wrapper = wrapRegistryStart(raw, () => {});
  assert.equal(Object.prototype.hasOwnProperty.call(raw, 'start'), true);
  wrapper.restore();
  assert.equal(Object.prototype.hasOwnProperty.call(raw, 'start'), false);
  assert.equal(raw.start, original);
});

test('restore puts back a pre-existing own start property', () => {
  const original = function originalStart() {
    return Promise.resolve('ok');
  };
  const raw = { start: original };
  const wrapper = wrapRegistryStart(raw, () => {});
  assert.equal(wrapper.hadOwnStart, true);
  wrapper.restore();
  assert.equal(Object.prototype.hasOwnProperty.call(raw, 'start'), true);
  assert.equal(raw.start, original);
});

test('restore is idempotent and never clobbers a foreign replacement', () => {
  const original = function originalStart() {
    return Promise.resolve('ok');
  };
  const raw = Object.create({ start: original });
  const wrapper = wrapRegistryStart(raw, () => {});
  wrapper.restore();
  wrapper.restore();
  assert.equal(raw.start, original);

  const raw2 = Object.create({ start: original });
  const wrapper2 = wrapRegistryStart(raw2, () => {});
  const foreign = function foreignStart() {
    return Promise.resolve('foreign');
  };
  raw2.start = foreign;
  wrapper2.restore();
  assert.equal(raw2.start, foreign);
});

test('an in-flight start is not tracked after restore', async () => {
  const gate = deferred();
  const handle = { agent: { id: 'late' }, dispose: async () => {} };
  const raw = { start: () => gate.promise };
  const tracked = [];
  const wrapper = wrapRegistryStart(raw, (value) => tracked.push(value));
  const pending = raw.start({ target: {} }, {});
  wrapper.restore();
  gate.resolve(handle);
  assert.equal(await pending, handle);
  assert.deepEqual(tracked, []);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
