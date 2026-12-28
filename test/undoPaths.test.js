'use strict';

// What undo accepts from a journal file: full local paths only, checked on their real path, and a file only with its recorded size and time.
// Everything happens in temporary folders; the user folder is swapped with one of them, so "AppData" here is never the real one.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// These tests are about a journal that sits in its folder, so the shared journal folder of the test run is turned off.
delete process.env.FCTL_JOURNAL_DIR;
delete process.env.NODE_TEST_CONTEXT;

const { undo } = require('../src/undo');
const journal = require('../src/journal');

const START = process.cwd();

function tempDir(t, root = os.tmpdir()) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(root, 'fc-undo-paths-')));
  // A test may have moved into the folder, which Windows cannot remove while it is the current folder.
  t.after(() => {
    process.chdir(START);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// A work folder next to a fake user folder that holds an AppData folder.
function setup(t, root) {
  const dir = tempDir(t, root);
  const home = path.join(dir, 'home');
  const hidden = path.join(home, 'AppData');
  const work = path.join(dir, 'work');
  fs.mkdirSync(hidden, { recursive: true });
  fs.mkdirSync(work);
  t.mock.method(os, 'homedir', () => home);
  return { home, hidden, work };
}

const stampOf = (file) => {
  const stat = fs.statSync(file, { bigint: true });
  return { size: Number(stat.size), mtimeMs: Math.floor(Number(stat.mtimeNs / 1000000n)) };
};

function writeJournal(work, base, step) {
  const folder = path.join(work, '.fctl-journal');
  fs.mkdirSync(folder, { recursive: true });
  const header = { type: 'run', version: 1, runId: 'deadbeef', command: 'rename', args: [], base, startedAt: 'x' };
  fs.writeFileSync(path.join(folder, 'fctl-journal-2026-01-01-000000-000-deadbeef.jsonl'), `${JSON.stringify(header)}\n${JSON.stringify({ type: 'step', seq: 1, ...step })}\n`);
  return folder;
}

// A move step whose undo would put `item` at `from`.
function moveBack(work, from) {
  const item = path.join(work, 'item.txt');
  fs.writeFileSync(item, 'x');
  return { op: 'move', from, to: item, stamp: stampOf(item) };
}

function assertUntouched(result, work, pattern) {
  assert.deepStrictEqual(result.steps.map((s) => s.status), ['mismatch']);
  assert.match(result.steps[0].message, pattern);
  assert.ok(fs.existsSync(path.join(work, 'item.txt')));
}

test('a journal with a relative folder is not followed', (t) => {
  const { work } = setup(t);
  const step = moveBack(work, path.join(work, 'other.txt'));
  const folder = writeJournal(work, '.', step);
  process.chdir(work);
  assert.throws(() => undo({ dir: folder }), /full local path of its folder/);
  assert.ok(fs.existsSync(step.to));
  assert.ok(!fs.existsSync(step.from));
});

test('a step with a relative path is not touched', (t) => {
  const { hidden, work } = setup(t);
  const folder = writeJournal(work, work, moveBack(work, path.join('..', 'home', 'AppData', 'planted.txt')));
  process.chdir(work);
  assertUntouched(undo({ dir: folder }), work, /not a full local path/);
  assert.deepStrictEqual(fs.readdirSync(hidden), []);
});

test('a step with a prefixed path is not touched', { skip: process.platform !== 'win32' }, (t) => {
  const { hidden, work } = setup(t);
  const folder = writeJournal(work, work, moveBack(work, `\\\\?\\${path.join(hidden, 'planted.txt')}`));
  assertUntouched(undo({ dir: folder }), work, /not a full local path/);
  assert.deepStrictEqual(fs.readdirSync(hidden), []);
});

test('a step through a junction into a protected place is not touched', (t) => {
  const { hidden, work } = setup(t);
  const link = path.join(work, 'link');
  fs.symlinkSync(hidden, link, 'junction');
  const folder = writeJournal(work, work, moveBack(work, path.join(link, 'planted.txt')));
  assertUntouched(undo({ dir: folder }), work, /protected path/);
  assert.deepStrictEqual(fs.readdirSync(hidden), []);
});

test('a step with a short name into a protected place is not touched', { skip: process.platform !== 'win32' }, (t) => {
  // A Dev Drive makes no short names, so this one runs in the system temp folder.
  const { home, hidden, work } = setup(t, process.env.FC_SYSTEM_TEMP ?? os.tmpdir());
  const short = execFileSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), ['/d', '/c', 'for %I in (AppData) do @echo %~sI'], { cwd: home, encoding: 'utf8' }).trim();
  if (path.basename(short).toLowerCase() === 'appdata') {
    // AppData is short enough to have no other name, so a long hidden-folder name is used.
    const long = path.join(home, '.settings-folder');
    fs.mkdirSync(long);
    const alias = execFileSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), ['/d', '/c', 'for %I in (.settings-folder) do @echo %~sI'], { cwd: home, encoding: 'utf8' }).trim();
    if (path.basename(alias).toLowerCase() === '.settings-folder') return t.skip('this volume makes no short names');
    const folder = writeJournal(work, work, moveBack(work, path.join(alias, 'planted.txt')));
    assertUntouched(undo({ dir: folder }), work, /protected path/);
    assert.deepStrictEqual(fs.readdirSync(long), []);
    return undefined;
  }
  const folder = writeJournal(work, work, moveBack(work, path.join(short, 'planted.txt')));
  assertUntouched(undo({ dir: folder }), work, /protected path/);
  assert.deepStrictEqual(fs.readdirSync(hidden), []);
  return undefined;
});

for (const op of ['move', 'copy', 'write', 'create']) {
  test(`a ${op} step on a file without a recorded size and time is not reversed`, (t) => {
    const { work } = setup(t);
    const item = path.join(work, 'item.txt');
    fs.writeFileSync(item, 'x');
    const fields = op === 'move' ? { from: path.join(work, 'old.txt'), to: item } : { path: item };
    const folder = writeJournal(work, work, { op, ...fields });
    for (const dryRun of [true, false]) assertUntouched(undo({ dir: folder, dryRun }), work, /no size and time/);
    assert.ok(!fs.existsSync(path.join(work, 'old.txt')));
  });
}
