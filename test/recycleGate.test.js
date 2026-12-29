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
const isWindows = process.platform === 'win32';

test.mock.method(os, 'homedir', () => path.join(path.parse(os.tmpdir()).root, 'fc-no-such-home'));

class Ended extends Error {}

function setup(t) {
  const gate = createGate();
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fc464-')));
  useGate(gate.dir, { exit: () => { throw new Ended(); } });
  t.after(() => {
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

test('a stop during the first batch of a removal leaves the later batches alone and the record complete', { skip: !isWindows }, (t) => {
  const { gate, dir } = setup(t);
  const journals = path.join(dir, 'journals');
  const before = process.env.FCTL_JOURNAL_DIR;
  process.env.FCTL_JOURNAL_DIR = journals;
  t.after(() => { if (before === undefined) delete process.env.FCTL_JOURNAL_DIR; else process.env.FCTL_JOURNAL_DIR = before; });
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
  const lines = fs.readdirSync(journals).flatMap((name) => fs.readFileSync(path.join(journals, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
  assert.strictEqual(lines.filter((line) => line.type === 'step' && line.op === 'recycle').length, 100);
  assert.strictEqual(lines.filter((line) => line.type === 'removal-outcome').flatMap((line) => line.updates).length, 100);
});
