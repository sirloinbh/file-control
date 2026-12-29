'use strict';

// The agreement between the UI server and its job process about a Recycle Bin move (#464).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { volumeStateAnswer } = require('./volumeState');
const { fakeRecycleFiles } = require('./fakeRecycleFiles');

// What the fake Recycle Bin does during a call. It is installed before the code under test is loaded.
let during = () => {};
const realExecFileSync = childProcess.execFileSync;
test.mock.method(childProcess, 'execFileSync', (file, args, options) => {
  const env = options?.env ?? {};
  const state = volumeStateAnswer(env, () => 'True|Fixed\r\n');
  if (state !== undefined) return state;
  if (env.FC_TARGET !== undefined) {
    during();
    fs.rmSync(env.FC_TARGET, { recursive: true });
    return undefined;
  }
  if (env.FC_RECYCLE_FILES !== undefined) {
    during();
    return fakeRecycleFiles(options, () => {});
  }
  return realExecFileSync(file, args, options);
});

const { createGate, hold, useGate } = require('../src/recycleGate');
const { remove, recycleFiles } = require('../src/commands');
const { execute } = require('../src/execute');
const { runConfirmedRemoval } = require('../src/removal');
const { fileStamp } = require('../src/stamp');
const isWindows = process.platform === 'win32';

test.mock.method(os, 'homedir', () => path.join(path.parse(os.tmpdir()).root, 'fc-no-such-home'));

class Ended extends Error {}

const linesIn = (journals) => fs.readdirSync(journals).flatMap((name) => fs.readFileSync(path.join(journals, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
const outcomes = (journals) => linesIn(journals).filter((line) => line.type === 'removal-outcome').flatMap((line) => line.updates);

function setup(t) {
  const gate = createGate();
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fc464-')));
  useGate(gate.dir, { exit: () => { throw new Ended(); } });
  const before = process.env.FCTL_JOURNAL_DIR;
  process.env.FCTL_JOURNAL_DIR = path.join(dir, 'journals');
  t.after(() => {
    if (before === undefined) delete process.env.FCTL_JOURNAL_DIR;
    else process.env.FCTL_JOURNAL_DIR = before;
    useGate(null);
    during = () => {};
    gate.remove();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { gate, dir, busy: () => fs.existsSync(path.join(gate.dir, 'busy')) };
}

test('hold runs the function as is outside a job process', () => {
  useGate(undefined);
  assert.strictEqual(hold(() => 7), 7);
});

test('a stop before a move starts nothing, a stop during a move takes effect after the outermost hold', (t) => {
  const { gate, busy } = setup(t);
  const done = [];
  assert.throws(() => hold(() => {
    assert.ok(busy());
    hold(() => assert.strictEqual(gate.requestStop(), true));
    done.push('recorded after the inner move');
  }), Ended);
  assert.ok(!busy());
  assert.strictEqual(gate.requestStop(), false);
  assert.throws(() => hold(() => done.push('never')), Ended);
  assert.deepStrictEqual(done, ['recorded after the inner move']);
});

test('nothing starts when the server gave up on the job and removed the folder', (t) => {
  const { gate } = setup(t);
  gate.remove();
  assert.throws(() => hold(() => assert.fail('must not run')), Ended);
});

test('a failing move clears the marker and keeps its error', (t) => {
  const { busy } = setup(t);
  assert.throws(() => hold(() => { throw new Error('locked'); }), /locked/);
  assert.ok(!busy());
});

test('rm and a batch hold the gate while PowerShell runs', { skip: !isWindows }, (t) => {
  const { dir, busy } = setup(t);
  const seen = [];
  during = () => seen.push(busy());
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
  remove([path.join(dir, 'a.txt')]);
  recycleFiles([{ path: path.join(dir, 'b.txt'), stamp: '0' }]);
  assert.deepStrictEqual(seen, [true, true]);
  assert.ok(!busy());
});

test('a stop during the sidecar batch of a removal still writes the outcomes', { skip: !isWindows }, (t) => {
  const { gate, dir } = setup(t);
  const files = ['a.mp4', 'a.srt'].map((name) => path.join(dir, name));
  for (const file of files) fs.writeFileSync(file, 'x');
  const item = (file, more) => ({ path: file, reason: 'test', stamp: fileStamp(fs.lstatSync(file, { bigint: true })), ...more });
  const plan = { target: dir, interactive: true, removals: [item(files[0])], sidecars: [item(files[1], { of: files[0] })], recent: [] };
  let calls = 0;
  during = () => { if (++calls === 2) gate.requestStop(); };
  const atEnd = [];
  // What the record says at the moment the process would end: a real exit runs no finally block after it.
  useGate(gate.dir, { exit: () => { atEnd.push(...outcomes(process.env.FCTL_JOURNAL_DIR)); throw new Ended(); } });
  assert.throws(() => runConfirmedRemoval(plan, { removed: [], failed: [] }, 'test', [{ path: files[0], reason: 'test' }]), Ended);
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(atEnd.map(({ index, outcome }) => [index, outcome]), [[0, 'removed'], [1, 'removed']]);
});

test('a stop during the first batch of a removal leaves the later batches alone and the record complete', { skip: !isWindows }, (t) => {
  const { gate, dir } = setup(t);
  const journals = path.join(dir, 'journals');
  const target = path.join(dir, 'target');
  fs.mkdirSync(target);
  // Files changed in the last 5 minutes are never removed, so the clock is moved forward.
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + 2 * 24 * 60 * 60 * 1000);
  // 101 empty old files: one batch of 100 and one of 1.
  const old = new Date('2020-01-01T00:00:00Z');
  for (let i = 0; i < 101; i++) {
    const file = path.join(target, `f${i}.dat`);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, old, old);
  }
  const { code } = execute(['remove-junk', target]).result;
  during = () => gate.requestStop();
  assert.throws(() => execute(['remove-junk', target, `--yes=${code}`]), Ended);
  assert.strictEqual(fs.readdirSync(target).filter((name) => name.endsWith('.dat')).length, 1);
  assert.strictEqual(linesIn(journals).filter((line) => line.type === 'step' && line.op === 'recycle').length, 100);
  assert.strictEqual(outcomes(journals).length, 100);
});
