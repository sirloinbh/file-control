'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { volumeStateAnswer } = require('./volumeState');
const { fakeRecycleFiles } = require('./fakeRecycleFiles');

// A fake Recycle Bin, installed before commands.js is imported. It remembers what was sent (a folder with its empty subfolders, or a file with its content)
// so that the fake restore can put it back, the way the real Recycle Bin would. It keeps only the last version of a path, and compares it with the stamp like RESTORE_SCRIPT;
// the script itself runs with real PowerShell in test/restore.test.js.
const bin = new Map();
let heldFiles = 0;
// The number of items of each restore run, and the paths Windows refuses to restore.
const restoreRuns = [];
const refused = new Set();
function restoreOne(target, mtime, size) {
  const kept = bin.get(target);
  if (!kept) return 'notfound';
  if (mtime !== '-' && (mtime !== String(kept.stamp.mtimeMs) || size !== String(kept.stamp.size ?? '-'))) return 'other';
  if (refused.has(target) || fs.existsSync(target)) return 'failed';
  if (kept.folders) {
    fs.mkdirSync(target);
    for (const sub of kept.folders) fs.mkdirSync(sub, { recursive: true });
  } else if (kept.held) fs.renameSync(kept.held, target);
  else fs.writeFileSync(target, kept.content);
  bin.delete(target);
  return 'ok';
}
const realExecFileSync = childProcess.execFileSync;
function folders(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(e.parentPath, e.name));
}
test.mock.method(childProcess, 'execFileSync', (file, args, options) => {
  const env = options?.env ?? {};
  const state = volumeStateAnswer(env, () => 'True|Fixed\r\n');
  if (state !== undefined) return state;
  if (env.FC_RESTORE !== undefined) {
    const lines = options.input.split('\n').filter(Boolean);
    restoreRuns.push(lines.length);
    return lines.map((line) => {
      const [id, mtime, size] = line.split(' ');
      return `${restoreOne(Buffer.from(id, 'base64').toString('utf16le'), mtime, size)} ${id}\r\n`;
    }).join('');
  }
  if (env.FC_RECYCLE_FILES !== undefined) {
    return fakeRecycleFiles(options, (target) => bin.set(target, { stamp: journal.stampOf(target), content: fs.readFileSync(target) }));
  }
  if (env.FC_BATCH !== undefined) {
    const lines = options.input.split('\n').filter(Boolean).map((line) => {
      const folder = Buffer.from(line, 'base64').toString('utf16le');
      bin.set(folder, { stamp: journal.stampOf(folder), folders: folders(folder) });
      fs.rmSync(folder, { recursive: true });
      return `ok ${line}`;
    });
    return `${lines.join('\r\n')}\r\n`;
  }
  if (env.FC_TARGET !== undefined) {
    const stat = fs.lstatSync(env.FC_TARGET);
    const kept = { stamp: journal.stampOf(env.FC_TARGET) };
    if (stat.isDirectory()) {
      bin.set(env.FC_TARGET, { ...kept, folders: folders(env.FC_TARGET) });
      fs.rmSync(env.FC_TARGET, { recursive: true });
    } else {
      // Like the real one, the file itself moves away and back, so it keeps its file ID and time.
      const held = path.join(process.env.FCTL_JOURNAL_DIR, `held-${heldFiles += 1}`);
      bin.set(env.FC_TARGET, { ...kept, held, content: fs.readFileSync(env.FC_TARGET) });
      fs.renameSync(env.FC_TARGET, held);
    }
    return undefined;
  }
  return realExecFileSync(file, args, options);
});

const { execute } = require('../src/execute');
const journal = require('../src/journal');
const { listRuns } = require('../src/undo');

// The temporary folder is under the AppData of the real user folder and is refused as a protected path, so the user folder is swapped with a fake path.
test.mock.method(os, 'homedir', () => path.join(path.parse(os.tmpdir()).root, 'fc-no-such-home'));

// Each test gets its own folder and its own journal folder.
function setup() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-undo-')));
  const journals = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-undo-journals-'));
  const before = process.env.FCTL_JOURNAL_DIR;
  process.env.FCTL_JOURNAL_DIR = journals;
  bin.clear();
  restoreRuns.length = 0;
  refused.clear();
  test.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(journals, { recursive: true, force: true });
    if (before === undefined) delete process.env.FCTL_JOURNAL_DIR;
    else process.env.FCTL_JOURNAL_DIR = before;
  });
  return dir;
}

function make(dir, files) {
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), f);
  }
}

function tree(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => `${e.isDirectory() ? 'd' : 'f'} ${path.relative(dir, path.join(e.parentPath, e.name)).replaceAll(path.sep, '/')}`)
    .sort();
}

// Journal ids sort by time, and runs made in the same second differ only by a random id, so a run is picked by what it is, not by order.
const run = (...argv) => execute(argv);

test('undo after flatten gives back the same folder tree', () => {
  const dir = setup();
  make(dir, ['top.txt', 'one/a.txt', 'one/two/b.txt']);
  const before = tree(dir);
  run('flatten', dir);
  assert.notDeepStrictEqual(tree(dir), before);
  const outcome = run('undo');
  assert.deepStrictEqual(tree(dir), before);
  assert.match(outcome.report, /reversed/);
  assert.strictEqual(outcome.failure, undefined);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'one', 'two', 'b.txt'), 'utf8'), 'one/two/b.txt');
});

test('a file changed after the run is not touched by undo and is reported', () => {
  const dir = setup();
  make(dir, ['a.txt', 'b.txt']);
  fs.mkdirSync(path.join(dir, 'out'));
  run('mv', path.join(dir, 'a.txt'), path.join(dir, 'b.txt'), path.join(dir, 'out'));
  fs.writeFileSync(path.join(dir, 'out', 'a.txt'), 'edited after the run, longer');
  const outcome = run('undo');
  // The unchanged file went back, the changed one stayed and is reported.
  assert.ok(fs.existsSync(path.join(dir, 'b.txt')));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'out', 'a.txt'), 'utf8'), 'edited after the run, longer');
  assert.ok(!fs.existsSync(path.join(dir, 'a.txt')));
  assert.match(outcome.report, /\[mismatch\].*changed after the run/);
  assert.ok(outcome.failure, 'the command ends as a failure');
  assert.match(outcome.failure.output, /\[mismatch\]/);
});

test('undo never overwrites a file that took the old name', () => {
  const dir = setup();
  make(dir, ['a.txt']);
  run('rename', path.join(dir, 'a.txt'), 'b.txt');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'new file with the old name');
  const outcome = run('undo');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'new file with the old name');
  assert.ok(fs.existsSync(path.join(dir, 'b.txt')));
  assert.match(outcome.report, /never overwrites/);
});

test('--dry-run shows the plan and changes nothing, and a done undo is not repeated', () => {
  const dir = setup();
  make(dir, ['a.txt']);
  run('rename', path.join(dir, 'a.txt'), 'b.txt');
  const preview = run('undo', '--dry-run');
  assert.match(preview.report, /\[Preview\] Move back/);
  assert.ok(fs.existsSync(path.join(dir, 'b.txt')));
  run('undo');
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')));
  // The rename run is marked undone; the newest run that is left to undo is the undo itself, which is skipped by default.
  const [undoRun, renameRun] = listRuns();
  assert.strictEqual(undoRun.command, 'undo');
  assert.strictEqual(renameRun.undone, true);
  assert.throws(() => run('undo'), /no run to undo/);
  assert.throws(() => run('undo', `--run=${renameRun.id}`), /already undone/);
});

test('undo --list shows the runs and their state', () => {
  const dir = setup();
  make(dir, ['a.txt']);
  run('rename', path.join(dir, 'a.txt'), 'b.txt');
  run('undo');
  const { report } = run('undo', '--list');
  assert.match(report, /rename\s+1 steps\s+ok\s+\(undone\)/);
  assert.match(report, /undo\s+1 steps\s+ok/);
});

test('cp, write and mkdir are undone, the created files go to the Recycle Bin', () => {
  const dir = setup();
  make(dir, ['a.txt']);
  const before = tree(dir);
  run('cp', path.join(dir, 'a.txt'), path.join(dir, 'c.txt'));
  run('undo');
  run('write', path.join(dir, 'w.txt'), 'hi');
  run('undo');
  run('mkdir', path.join(dir, 'x', 'y'));
  run('undo');
  assert.deepStrictEqual(tree(dir), before);
  assert.ok(bin.has(path.join(dir, 'c.txt')) && bin.has(path.join(dir, 'w.txt')));
});

test('a file removed with rm comes back from the Recycle Bin, unless the path is taken or it is gone', () => {
  const dir = setup();
  make(dir, ['a.txt', 'b.txt']);
  run('rm', path.join(dir, 'a.txt'));
  run('rm', path.join(dir, 'b.txt'));
  const [second, first] = listRuns();
  // The second run (b.txt) is undone first. Its path is free, so it comes back.
  run('undo');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'b.txt');
  // For the first run the path is taken by a new file, so nothing is restored over it.
  fs.writeFileSync(path.join(dir, 'a.txt'), 'taken');
  const outcome = run('undo', `--run=${first.id}`);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'taken');
  assert.match(outcome.report, /exists again/);
  assert.ok(second.id !== first.id);
});

test('a permanent delete is reported as irreversible and does not stop the other steps', () => {
  const dir = setup();
  make(dir, ['a.txt']);
  run('rm', '--permanent', path.join(dir, 'a.txt'));
  const outcome = run('undo');
  assert.match(outcome.report, /\[irreversible\].*deleted permanently/);
  assert.strictEqual(outcome.failure, undefined);
  assert.strictEqual(listRuns().find((r) => r.command === 'rm').undone, true);
});

test('a second undo continues with the steps the first one could not do', () => {
  const dir = setup();
  make(dir, ['a.txt', 'b.txt']);
  fs.mkdirSync(path.join(dir, 'out'));
  run('mv', path.join(dir, 'a.txt'), path.join(dir, 'b.txt'), path.join(dir, 'out'));
  fs.writeFileSync(path.join(dir, 'out', 'a.txt'), 'changed, so it stays');
  assert.ok(run('undo').failure);
  // The user puts the original content back; the first step stays reversed, the second one now goes.
  fs.writeFileSync(path.join(dir, 'out', 'a.txt'), 'a.txt');
  const mtime = journal.readJournal(listRuns().find((r) => r.command === 'mv').file).steps.find((s) => s.to.endsWith('a.txt')).stamp.mtimeMs;
  fs.utimesSync(path.join(dir, 'out', 'a.txt'), new Date(mtime), new Date(mtime));
  const outcome = run('undo');
  assert.match(outcome.report, /already reversed earlier/);
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')) && fs.existsSync(path.join(dir, 'b.txt')));
  assert.strictEqual(outcome.failure, undefined);
});

test('undo refuses a path argument, --force and --permanent, and --list belongs to undo only', () => {
  const dir = setup();
  assert.throws(() => run('undo', dir), /takes no path/);
  assert.throws(() => run('undo', '--force'), /never overwrites/);
  assert.throws(() => run('ls', dir, '--list'), /--list can be used only with undo/);
  assert.throws(() => run('undo', '--run=zzzz'), /No run with the id zzzz/);
});

test('--dry-run of flatten and mkdir x/y plans the whole run without mismatches, and the real run then does it', () => {
  const dir = setup();
  make(dir, ['top.txt', 'one/a.txt', 'one/two/b.txt']);
  const before = tree(dir);
  run('flatten', dir);
  const flattened = tree(dir);
  const preview = run('undo', '--dry-run');
  assert.doesNotMatch(preview.report, /\[mismatch\]/);
  assert.strictEqual(preview.failure, undefined);
  assert.deepStrictEqual(tree(dir), flattened, 'the preview changed nothing');
  const real = run('undo');
  assert.deepStrictEqual(tree(dir), before);
  const count = (text) => Number(/(\d+) (?:would be )?reversed/.exec(text)[1]);
  assert.strictEqual(count(preview.report), count(real.report));

  run('mkdir', path.join(dir, 'x', 'y'));
  const planned = run('undo', '--dry-run');
  assert.doesNotMatch(planned.report, /\[mismatch\]/);
  assert.strictEqual(planned.failure, undefined);
  assert.match(planned.report, /2 would be reversed/);
  run('undo');
  assert.deepStrictEqual(tree(dir), before);
});

test('a file replaced by another file of the same size and time is not removed by undo', () => {
  const dir = setup();
  make(dir, ['a.txt']);
  run('cp', path.join(dir, 'a.txt'), path.join(dir, 'c.txt'));
  const { mtimeMs } = fs.statSync(path.join(dir, 'c.txt'));
  // Replace the copy by a new file (a new file ID) with the same size and modification time.
  fs.rmSync(path.join(dir, 'c.txt'));
  fs.writeFileSync(path.join(dir, 'c.txt'), 'X'.repeat('a.txt'.length));
  fs.utimesSync(path.join(dir, 'c.txt'), new Date(mtimeMs), new Date(mtimeMs));
  const outcome = run('undo');
  assert.match(outcome.report, /\[mismatch\].*(replaced by another file|changed after the run)/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'c.txt'), 'utf8'), 'XXXXX');
});

// Two folders of one test act as two drives: a rename or a hard link between them fails with EXDEV, as Windows does.
function twoDrives(t, dir) {
  const [one, two] = ['one', 'two'].map((name) => path.join(dir, name));
  fs.mkdirSync(one);
  fs.mkdirSync(two);
  const side = (p) => (p.startsWith(one + path.sep) ? 1 : p.startsWith(two + path.sep) ? 2 : 0);
  for (const name of ['renameSync', 'linkSync']) {
    const real = fs[name];
    t.mock.method(fs, name, (from, to) => {
      if (side(from) !== side(to)) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      return real(from, to);
    });
  }
  return [one, two];
}

// Rewrites the journal of the newest mv the way it was written before the moved flag (#455).
function dropMovedFlag() {
  const { file } = listRuns().find((r) => r.command === 'mv');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(',"moved":true', ''));
}

for (const old of [false, true]) {
  test(`undo moves a file, a folder and a video with sidecars back to the other drive${old ? ' (journal without the moved flag)' : ''} (#455)`, (t) => {
    const dir = setup();
    const [one, two] = twoDrives(t, dir);
    make(one, ['a.txt', 'folder/in/b.txt', 'film.mp4', 'film.srt']);
    const time = new Date('2020-01-02T03:04:05Z');
    fs.utimesSync(path.join(one, 'a.txt'), time, time);
    const before = tree(dir);
    run('mv', path.join(one, 'a.txt'), path.join(one, 'folder'), path.join(one, 'film.mp4'), two);
    const moved = tree(dir);
    assert.ok(moved.includes('f two/a.txt') && moved.includes('f two/film.srt') && !moved.includes('f one/a.txt'));
    if (old) dropMovedFlag();
    const preview = run('undo', '--dry-run');
    assert.match(preview.report, /4 would be reversed, 0 not touched because the state changed, 0 cannot be reversed/);
    assert.deepStrictEqual(tree(dir), moved);
    const outcome = run('undo');
    assert.strictEqual(outcome.failure, undefined);
    assert.match(outcome.report, /4 reversed, 0 not touched because the state changed, 0 cannot be reversed/);
    assert.deepStrictEqual(tree(dir), before);
    assert.strictEqual(fs.readFileSync(path.join(one, 'a.txt'), 'utf8'), 'a.txt');
    assert.strictEqual(fs.statSync(path.join(one, 'a.txt')).mtimeMs, time.getTime());
    assert.strictEqual(bin.size, 0, 'nothing went to the Recycle Bin');
    // The undo is a run like any other, so it can be undone too.
    run('undo', `--run=${listRuns().find((r) => r.command === 'undo').id}`);
    assert.deepStrictEqual(tree(dir), moved);
  });
}

test('undo of a cross-drive move keeps the destination when the source is back or the file changed, and can be retried (#455)', (t) => {
  const dir = setup();
  const [one, two] = twoDrives(t, dir);
  make(one, ['a.txt', 'folder/b.txt']);
  run('mv', path.join(one, 'a.txt'), path.join(one, 'folder'), two);
  fs.writeFileSync(path.join(one, 'a.txt'), 'new file');
  fs.mkdirSync(path.join(one, 'folder'));
  const outcome = run('undo');
  assert.ok(outcome.failure);
  assert.match(outcome.report, /\[mismatch\].*folder exists again.*Keep/);
  assert.doesNotMatch(outcome.report, /remove it yourself/);
  assert.strictEqual(fs.readFileSync(path.join(one, 'a.txt'), 'utf8'), 'new file');
  assert.ok(fs.existsSync(path.join(two, 'a.txt')) && fs.existsSync(path.join(two, 'folder', 'b.txt')));
  assert.strictEqual(bin.size, 0);
  fs.rmSync(path.join(one, 'a.txt'));
  fs.rmdirSync(path.join(one, 'folder'));
  assert.strictEqual(run('undo').failure, undefined);
  assert.deepStrictEqual(tree(dir), ['d one', 'd one/folder', 'd two', 'f one/a.txt', 'f one/folder/b.txt']);
});

test('a copy back that fails midway leaves the destination whole and nothing at the old place (#455)', (t) => {
  const dir = setup();
  const [one, two] = twoDrives(t, dir);
  make(one, ['folder/a.txt', 'folder/b.txt']);
  run('mv', path.join(one, 'folder'), two);
  const moved = tree(dir);
  // A copy that ends without an error but misses a file is found by the check.
  const cpSync = fs.cpSync;
  const mock = t.mock.method(fs, 'cpSync', (from, to, options) => {
    cpSync(from, to, options);
    fs.rmSync(path.join(to, 'b.txt'));
  });
  assert.match(run('undo').report, /\[mismatch\].*not complete/);
  assert.deepStrictEqual(tree(dir), moved);
  mock.mock.mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
  assert.match(run('undo').report, /\[mismatch\].*ENOSPC/);
  assert.deepStrictEqual(tree(dir), moved);
});

test('undo of cp keeps the copy when its original is gone (#455)', () => {
  const dir = setup();
  make(dir, ['a.txt']);
  run('cp', path.join(dir, 'a.txt'), path.join(dir, 'c.txt'));
  fs.rmSync(path.join(dir, 'a.txt'));
  const outcome = run('undo');
  assert.ok(outcome.failure);
  assert.match(outcome.report, /\[mismatch\].*may be the only copy/);
  assert.ok(fs.existsSync(path.join(dir, 'c.txt')));
});

test('undo of a cross-drive move says what is left when the other drive cannot be cleared (#455)', (t) => {
  const dir = setup();
  const [one, two] = twoDrives(t, dir);
  make(one, ['a.txt']);
  run('mv', path.join(one, 'a.txt'), two);
  const rmSync = fs.rmSync;
  t.mock.method(fs, 'rmSync', (p, options) => {
    if (p === path.join(two, 'a.txt')) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return rmSync(p, options);
  });
  assert.match(run('undo').report, /Move back: .*one.a\.txt is complete, but .*two.a\.txt could not be fully deleted \(EBUSY\)/);
  assert.strictEqual(fs.readFileSync(path.join(one, 'a.txt'), 'utf8'), 'a.txt');
});

test('a cross-drive move that cannot fully delete the source names the complete copy, and undo keeps it (#463)', (t) => {
  const dir = setup();
  const [one, two] = twoDrives(t, dir);
  make(one, ['Photos/a.jpg', 'Photos/locked.jpg']);
  // The first file is deleted, then a locked one stops the deletion.
  const rmSync = fs.rmSync;
  const locked = t.mock.method(fs, 'rmSync', (p, options) => {
    if (p !== path.join(one, 'Photos')) return rmSync(p, options);
    rmSync(path.join(p, 'a.jpg'));
    throw Object.assign(new Error('locked'), { code: 'EBUSY' });
  });
  assert.throws(() => run('mv', path.join(one, 'Photos'), two), (err) => {
    assert.match(err.message, /two.Photos is a complete copy, but the source could not be fully deleted: .*one.Photos \(EBUSY\)/);
    assert.match(err.message, /Keep .*two.Photos/);
    return true;
  });
  locked.mock.restore();
  const mv = listRuns().find((r) => r.command === 'mv');
  assert.strictEqual(mv.status, 'failed');
  assert.deepStrictEqual(journal.readJournal(mv.file).steps.map((step) => [step.op, step.partial]), [['copy', undefined], ['delete', true]]);

  const after = tree(dir);
  const outcome = run('undo');
  assert.ok(outcome.failure);
  assert.match(outcome.report, /\[mismatch\].*was not fully deleted.*only complete copy/);
  assert.deepStrictEqual(tree(dir), after);
  assert.strictEqual(bin.size, 0);

  // Once the rest of the source is gone, the same undo moves the complete copy back.
  fs.rmSync(path.join(one, 'Photos'), { recursive: true });
  assert.strictEqual(run('undo').failure, undefined);
  assert.deepStrictEqual(tree(dir), ['d one', 'd one/Photos', 'd two', 'f one/Photos/a.jpg', 'f one/Photos/locked.jpg']);
});

test('undo of an older rm does not bring back a newer version of the file, and can be retried (#467)', () => {
  const dir = setup();
  const file = path.join(dir, 'report.txt');
  fs.writeFileSync(file, 'old');
  run('rm', file);
  const [first] = listRuns();
  const old = bin.get(file);
  fs.writeFileSync(file, 'a newer version');
  run('rm', file);
  const newer = bin.get(file);
  const outcome = run('undo', `--run=${first.id}`);
  assert.ok(outcome.failure);
  assert.match(outcome.report, /\[mismatch\].*only has other versions/);
  assert.ok(!fs.existsSync(file));
  assert.strictEqual(bin.get(file), newer);
  assert.strictEqual(listRuns().find((r) => r.id === first.id).undone, false);
  bin.set(file, old);
  assert.strictEqual(run('undo', `--run=${first.id}`).failure, undefined);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'old');
});

test('a recycle step of an old journal without a stamp still restores, with a note (#467)', () => {
  const dir = setup();
  make(dir, ['a.txt']);
  run('rm', path.join(dir, 'a.txt'));
  const { file } = listRuns()[0];
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/,"stamp":\{[^}]*\}/, ''));
  assert.strictEqual(journal.readJournal(file).steps[0].stamp, undefined);
  const outcome = run('undo');
  assert.strictEqual(outcome.failure, undefined);
  assert.match(outcome.report, /Restore from the Recycle Bin: .*no size and time/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'a.txt');
});

// A run that was killed in the middle of a removal batch: the record is written, `sent` went to the (fake) Recycle Bin, and there is no outcome, no end line and no step for them.
function killedRemoval(dir, names, sent) {
  make(dir, names);
  const opened = journal.begin('remove-broken', [dir], {});
  const { writeRemovalLog } = require('../src/removalLog');
  writeRemovalLog(dir, 'broken files', names.map((name) => ({ path: path.join(dir, name), reason: 'test' })));
  for (const name of sent) {
    const file = path.join(dir, name);
    bin.set(file, { stamp: journal.stampOf(file), content: fs.readFileSync(file) });
    fs.rmSync(file);
  }
  const { runId, file } = opened;
  journal.finish(opened);
  // The kill: no end line.
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter((line) => !line.includes('"type":"end"')).join('\n'));
  return runId;
}

test('plain undo stops at a removal that was killed in its first batch instead of reversing an older run (#468)', () => {
  const dir = setup();
  make(dir, ['a.txt']);
  run('rename', path.join(dir, 'a.txt'), 'b.txt');
  const id = killedRemoval(dir, ['1.mp4', '2.mp4', '3.mp4'], ['1.mp4', '2.mp4']);
  const before = tree(dir);
  assert.throws(() => run('undo'), (err) => err.message.includes(id) && /remove-broken.*was interrupted.*2 of them/.test(err.message));
  assert.deepStrictEqual(tree(dir), before);
  assert.match(run('undo', '--list').report, new RegExp(`${id}.*interrupted.*2 more removed without a step`));

  assert.match(run('undo', `--run=${id}`, '--dry-run').report, /Restore from the Recycle Bin, if it is there: .*2 would be reversed, 0 not touched/s);
  assert.deepStrictEqual(tree(dir), before);
  assert.strictEqual(run('undo', `--run=${id}`).failure, undefined);
  assert.deepStrictEqual(tree(dir), ['f 1.mp4', 'f 2.mp4', 'f 3.mp4', 'f b.txt']);
  // Now the older run is the newest one that is left.
  run('undo');
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')));
});

test('a file of a killed removal that is not in the Recycle Bin is reported and does not keep the run open (#468)', () => {
  const dir = setup();
  make(dir, ['a.txt']);
  run('rename', path.join(dir, 'a.txt'), 'b.txt');
  // 2.mp4 was never sent, and the person moved it away after the kill.
  const id = killedRemoval(dir, ['1.mp4', '2.mp4'], ['1.mp4']);
  fs.renameSync(path.join(dir, '2.mp4'), path.join(dir, 'kept.mp4'));
  const outcome = run('undo', `--run=${id}`);
  assert.strictEqual(outcome.failure, undefined);
  assert.match(outcome.report, /\[irreversible\].*2\.mp4.*neither in place nor in the Recycle Bin/);
  assert.ok(fs.existsSync(path.join(dir, '1.mp4')));
  run('undo');
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')));
});

test('undo of a killed removal says so when another file took the place of one that was sent (#468)', () => {
  const dir = setup();
  const id = killedRemoval(dir, ['1.mp4'], ['1.mp4']);
  fs.writeFileSync(path.join(dir, '1.mp4'), 'a new file');
  assert.match(run('undo', `--run=${id}`).report, /\[irreversible\].*another or a changed file is there now/);
  assert.strictEqual(fs.readFileSync(path.join(dir, '1.mp4'), 'utf8'), 'a new file');
});

test('a removal that was killed before it sent anything does not stop undo (#468)', () => {
  const dir = setup();
  make(dir, ['a.txt']);
  run('rename', path.join(dir, 'a.txt'), 'b.txt');
  killedRemoval(dir, ['1.mp4'], []);
  run('undo');
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')) && fs.existsSync(path.join(dir, '1.mp4')));
});

test('a removal record with a network path is neither looked at nor followed (#468)', (t) => {
  const dir = setup();
  const id = killedRemoval(dir, ['1.mp4'], ['1.mp4']);
  const { file } = listRuns().find((r) => r.id === id);
  const far = '\\\\server.invalid\\share\\1.mp4';
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(JSON.stringify(path.join(dir, '1.mp4')), () => JSON.stringify(far)));
  const lstatSync = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (p, options) => {
    assert.ok(!String(p).includes('server.invalid'), 'the network path was looked at');
    return lstatSync(p, options);
  });
  assert.match(run('undo', '--list').report, /1 more removed/);
  assert.match(run('undo', `--run=${id}`).report, /\[mismatch\].*not a full local path/);
});

// fs.cpSync that copies a.txt of a folder and then fails, as with a locked or full destination.
function failingCopy(t) {
  const cpSync = fs.cpSync;
  t.mock.method(fs, 'cpSync', (from, to, options) => {
    if (path.basename(from) !== 'bad') return cpSync(from, to, options);
    fs.mkdirSync(to, { recursive: true });
    fs.copyFileSync(path.join(from, 'a.txt'), path.join(to, 'a.txt'));
    throw Object.assign(new Error('locked'), { code: 'EBUSY' });
  });
}

const lastSteps = (command) => journal.readJournal(listRuns().find((r) => r.command === command).file).steps.map((s) => [s.op, path.basename(s.to ?? s.path), s.existed, s.partial]);

test('cp that fails midway lists what was copied and leaves no incomplete new destination (#466)', (t) => {
  const dir = setup();
  make(dir, ['one.txt', 'bad/a.txt', 'bad/b.txt']);
  fs.mkdirSync(path.join(dir, 'out'));
  failingCopy(t);
  assert.throws(() => run('cp', path.join(dir, 'one.txt'), path.join(dir, 'bad'), path.join(dir, 'out')), (err) => /locked\nItems already handled:\nCopy: .*one\.txt/.test(err.message));
  assert.deepStrictEqual(tree(path.join(dir, 'out')), ['f one.txt']);
  assert.deepStrictEqual(lastSteps('cp'), [['copy', 'one.txt', false, undefined]]);
  // The folders that the copy made on the way go too.
  assert.throws(() => run('cp', path.join(dir, 'bad'), path.join(dir, 'x', 'y', 'z')), /locked/);
  assert.ok(!fs.existsSync(path.join(dir, 'x')));
});

test('cp that fails while it merges says that files may be replaced and journals a partial step (#466)', (t) => {
  const dir = setup();
  make(dir, ['bad/a.txt', 'bad/b.txt', 'out/bad/a.txt', 'out/bad/keep.txt']);
  failingCopy(t);
  assert.throws(() => run('cp', '--force', path.join(dir, 'bad'), path.join(dir, 'out')), /Could not copy all of .*EBUSY.*may already be added or replaced/);
  assert.ok(fs.existsSync(path.join(dir, 'out', 'bad', 'keep.txt')));
  assert.deepStrictEqual(lastSteps('cp'), [['copy', 'bad', true, true]]);
  assert.match(run('undo').report, /\[irreversible\].*earlier content cannot be restored/);
});

test('rm that fails midway lists what was removed, and a partly deleted folder is journaled as partial (#466)', (t) => {
  const dir = setup();
  make(dir, ['a.txt', 'b.txt', 'c.txt', 'folder/x.txt', 'folder/y.txt']);
  const rmSync = fs.rmSync;
  t.mock.method(fs, 'rmSync', (p, options) => {
    if (p === path.join(dir, 'folder')) rmSync(path.join(p, 'x.txt'));
    if (p === path.join(dir, 'folder') || p === path.join(dir, 'b.txt')) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return rmSync(p, options);
  });
  const all = ['a.txt', 'b.txt', 'c.txt'].map((name) => path.join(dir, name));
  assert.throws(() => run('rm', '--permanent', ...all), (err) => /locked\nItems already handled:\nDelete permanently: .*a\.txt$/.test(err.message));
  assert.deepStrictEqual(lastSteps('rm'), [['delete', 'a.txt', undefined, undefined]]);
  assert.throws(() => run('rm', '--permanent', path.join(dir, 'c.txt'), path.join(dir, 'folder')), /Could not fully delete .*folder \(EBUSY\)[^]*Items already handled:\nDelete permanently: .*c\.txt$/);
  assert.match(run('undo').report, /folder may be partly deleted permanently/);
  assert.ok(fs.existsSync(path.join(dir, 'folder', 'y.txt')));
});

test('rm to the Recycle Bin that fails on a later item lists the earlier ones (#466)', () => {
  const dir = setup();
  make(dir, ['a.txt', 'b.txt']);
  // b.txt is gone when its turn comes: it was named twice.
  assert.throws(() => run('rm', path.join(dir, 'a.txt'), path.join(dir, 'b.txt'), path.join(dir, 'b.txt')), (err) => /does not exist: .*b\.txt\nItems already handled:\nMove to the Recycle Bin: .*a\.txt\nMove to the Recycle Bin: .*b\.txt$/.test(err.message));
  assert.ok(bin.has(path.join(dir, 'a.txt')) && bin.has(path.join(dir, 'b.txt')));
});

test('undo of rename --force brings back both the renamed and the replaced file (#465)', () => {
  const dir = setup();
  make(dir, ['a.txt', 'b.txt']);
  const before = tree(dir);
  run('rename', '--force', path.join(dir, 'a.txt'), 'b.txt');
  assert.deepStrictEqual(tree(dir), ['f b.txt']);
  assert.strictEqual(run('undo').failure, undefined);
  assert.deepStrictEqual(tree(dir), before);
  for (const name of ['a.txt', 'b.txt']) assert.strictEqual(fs.readFileSync(path.join(dir, name), 'utf8'), name);
});

test('the sidecars follow a video renamed with --force even when the replaced video cannot be recycled (#465)', (t) => {
  const dir = setup();
  make(dir, ['a.mp4', 'a.srt', 'b.mp4']);
  const fake = childProcess.execFileSync;
  t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    if (options?.env?.FC_TARGET !== undefined) throw Object.assign(new Error('recycle'), { status: 77, stdout: '' });
    return fake(file, args, options);
  });
  assert.throws(() => run('rename', '--force', path.join(dir, 'a.mp4'), 'b.mp4'), /Moved, but could not send to the Recycle Bin the previous destination: .*\.fctl-old-/);
  const names = fs.readdirSync(dir);
  assert.ok(names.includes('b.srt') && !names.includes('a.srt'));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'b.mp4'), 'utf8'), 'a.mp4');
});

test('when a sidecar cannot follow a rename --force, the error says where the replaced video is (#465)', (t) => {
  const dir = setup();
  make(dir, ['a.mp4', 'a.srt', 'b.mp4']);
  const renameSync = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'b.srt') throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return renameSync(from, to);
  });
  assert.throws(() => run('rename', '--force', path.join(dir, 'a.mp4'), 'b.mp4'), /locked The item that was at .*b\.mp4 is in the Recycle Bin/);
  assert.deepStrictEqual(tree(dir), ['f a.mp4', 'f a.srt']);
  assert.strictEqual(run('undo').failure, undefined);
  assert.deepStrictEqual(tree(dir), ['f a.mp4', 'f a.srt', 'f b.mp4']);
});

test('links in a folder still lead to a file after a move to another drive and after its undo (#499)', (t) => {
  const dir = setup();
  const [one, two] = twoDrives(t, dir);
  make(one, ['shared/x.txt', 'folder/a.txt', 'folder/in/b.txt', 'folder/in/deep/c.txt']);
  const link = (target, name, type) => fs.symlinkSync(target, path.join(one, 'folder', name), type);
  try {
    link('a.txt', 'inside.txt', 'file');
  } catch (err) {
    if (err.code === 'EPERM') return t.skip('symbolic links cannot be made here');
    throw err;
  }
  link(path.join('..', 'a.txt'), path.join('in', 'up.txt'), 'file');
  link('in', 'inside-folder', 'dir');
  link(path.join('..', 'folder', 'a.txt'), 'around.txt', 'file');
  link(path.join('..', 'shared', 'x.txt'), 'outside.txt', 'file');
  if (process.platform === 'win32') link(path.join(one, 'shared'), 'junction', 'junction');
  const reads = { 'inside.txt': 'folder/a.txt', 'in/up.txt': 'folder/a.txt', 'inside-folder/b.txt': 'folder/in/b.txt', 'around.txt': 'folder/a.txt', 'outside.txt': 'shared/x.txt', ...(process.platform === 'win32' ? { 'junction/x.txt': 'shared/x.txt' } : {}) };
  const check = (root) => {
    for (const [name, content] of Object.entries(reads)) assert.strictEqual(fs.readFileSync(path.join(root, name), 'utf8'), content, name);
    assert.strictEqual(fs.readlinkSync(path.join(root, 'inside.txt')), 'a.txt');
    assert.strictEqual(path.normalize(fs.readlinkSync(path.join(root, 'in', 'up.txt'))), path.join('..', 'a.txt'));
  };
  check(path.join(one, 'folder'));
  // The folder gets another name there.
  run('mv', path.join(one, 'folder'), path.join(two, 'renamed'));
  assert.ok(!fs.existsSync(path.join(one, 'folder')));
  check(path.join(two, 'renamed'));
  assert.strictEqual(run('undo').failure, undefined);
  assert.ok(!fs.existsSync(path.join(two, 'renamed')));
  check(path.join(one, 'folder'));
});

test('undo brings back the files of an rm that was killed in the middle of a batch (#475)', () => {
  const dir = setup();
  make(dir, ['1.txt', '2.txt', '3.txt']);
  run('rm', ...['1.txt', '2.txt', '3.txt'].map((name) => path.join(dir, name)));
  // A killed process leaves the record that was written before the batch, and no step and no end line.
  const [latest] = listRuns();
  const lines = fs.readFileSync(latest.file, 'utf8').split('\n').filter((line) => /^\{"type":"(?:run|removal)"/.test(line));
  assert.strictEqual(lines.length, 2);
  fs.writeFileSync(latest.file, `${lines.join('\n')}\n`);
  assert.throws(() => run('undo'), /was interrupted while it sent files to the Recycle Bin, and 3 of them/);
  assert.strictEqual(run('undo', `--run=${latest.id}`).failure, undefined);
  assert.deepStrictEqual(tree(dir), ['f 1.txt', 'f 2.txt', 'f 3.txt']);
});

test('undo of a finished rm of several files brings each one back once (#475)', () => {
  const dir = setup();
  make(dir, ['1.txt', '2.txt', 'sub/3.txt']);
  run('rm', path.join(dir, '1.txt'), path.join(dir, '2.txt'), path.join(dir, 'sub', '3.txt'));
  assert.match(run('undo').report, /3 reversed, 0 not touched/);
  for (const name of ['1.txt', '2.txt', 'sub/3.txt']) assert.ok(fs.existsSync(path.join(dir, name)), name);
});

test('an rm that stops leaves no file pending in the journal (#475)', () => {
  const dir = setup();
  make(dir, ['1.txt', '2.txt', 'sub/3.txt', '4.txt', 'later/x.txt', '5.txt', '6.txt']);
  const p = (name) => path.join(dir, name);
  // sub/3.txt goes with sub, so its batch fails for it and the command stops after that batch. 5.txt and 6.txt are never sent.
  assert.throws(() => run('rm', ...['1.txt', '2.txt', 'sub', 'sub/3.txt', '4.txt', 'later', '5.txt', '6.txt'].map(p)), /Items already handled/);
  const read = journal.readJournal(listRuns()[0].file);
  const outcomes = Object.fromEntries(read.outcomes.map((update) => [path.basename(read.removal.items[update.index].path), update.outcome]));
  assert.deepStrictEqual(outcomes, { '1.txt': 'removed', '2.txt': 'removed', '3.txt': 'failed', '4.txt': 'removed', '5.txt': 'failed', '6.txt': 'failed' });
  assert.deepStrictEqual(tree(dir).filter((line) => line.startsWith('f ')).length, 3);
});

// Sends files to the fake Recycle Bin with one rm.
function removed(dir, names) {
  make(dir, names);
  const paths = names.map((name) => path.join(dir, name));
  run('rm', ...paths);
  return paths;
}

test('undo restores in batches of 100 with progress lines, and the preview has none (#474)', () => {
  const dir = setup();
  const paths = removed(dir, Array.from({ length: 230 }, (_, i) => `f${i}.txt`));
  const lines = [];
  const progress = (line) => lines.push(line);
  execute(['undo', '--dry-run'], { progress });
  assert.deepStrictEqual([restoreRuns, lines], [[], []]);
  const outcome = execute(['undo'], { progress });
  assert.strictEqual(outcome.failure, undefined);
  assert.deepStrictEqual(restoreRuns, [100, 100, 30]);
  assert.ok(paths.every((p) => fs.existsSync(p)));
  assert.strictEqual(lines.length, 233);
  assert.strictEqual(lines[0], 'Restoring 100 items from the Recycle Bin...');
  assert.strictEqual(lines[1], `1/230 Restore from the Recycle Bin: ${paths[229]}`);
  assert.strictEqual(lines.at(-1), `230/230 Restore from the Recycle Bin: ${paths[0]}`);
});

test('each step of a batch is marked from its own result, and a second undo sends only the rest (#474)', () => {
  const dir = setup();
  const [ok, emptied, stuck, taken, last] = removed(dir, ['ok.txt', 'emptied.txt', 'stuck.txt', 'taken.txt', 'last.txt']);
  const { id, file } = listRuns()[0];
  const kept = bin.get(emptied);
  bin.delete(emptied);
  refused.add(stuck);
  fs.writeFileSync(taken, 'a new file');
  // A progress display that fails changes nothing.
  const outcome = execute(['undo'], { progress: () => { throw new Error('closed'); } });
  assert.ok(outcome.failure);
  assert.deepStrictEqual(restoreRuns, [4]);
  // The report keeps the order of the steps, last first.
  const reported = outcome.report.split('\n').slice(1, -1);
  [/^Restore .*last\.txt$/, /^\[mismatch\] .*taken\.txt exists again/, /^\[mismatch\] .*stuck\.txt is in the Recycle Bin, but/, /^\[mismatch\] .*emptied\.txt is not in the Recycle Bin/, /^Restore .*ok\.txt$/]
    .forEach((pattern, i) => assert.match(reported[i], pattern));
  assert.strictEqual(fs.readFileSync(taken, 'utf8'), 'a new file');
  const read = journal.readJournal(file);
  assert.deepStrictEqual(read.steps.filter((step) => read.reversed.has(step.seq)).map((step) => step.path).sort(), [last, ok].sort());
  assert.strictEqual(read.undone, false);
  bin.set(emptied, kept);
  refused.clear();
  fs.rmSync(taken);
  assert.strictEqual(run('undo', `--run=${id}`).failure, undefined);
  assert.deepStrictEqual(restoreRuns, [4, 3]);
  assert.strictEqual(journal.readJournal(file).undone, true);
});

test('an item inside a folder of the same batch is restored after the folder (#474)', () => {
  const dir = setup();
  make(dir, ['sub/a.txt', 'b.txt']);
  run('rm', path.join(dir, 'b.txt'), path.join(dir, 'sub', 'a.txt'), path.join(dir, 'sub'));
  const outcome = run('undo');
  assert.strictEqual(outcome.failure, undefined);
  assert.deepStrictEqual(tree(dir), ['d sub', 'f b.txt', 'f sub/a.txt']);
  assert.deepStrictEqual(restoreRuns, [1, 2]);
});
