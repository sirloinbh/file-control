'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

// The temporary folder is under the AppData of the real user folder and is refused as a protected path, so the user folder is swapped with a fake path.
test.mock.method(os, 'homedir', () => path.join(path.parse(os.tmpdir()).root, 'fc-no-such-home'));

// npm test sends the journals of all test files to one folder, and undo takes the newest run there. The files run side by side, so this one keeps its runs apart.
process.env.FCTL_JOURNAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-sort-journal-'));
test.after(() => fs.rmSync(process.env.FCTL_JOURNAL_DIR, { recursive: true, force: true }));

const { FcError } = require('../src/commands');
const { kindFolder, monthFolder, planSortWith, sortBy, formatSort } = require('../src/sort');
const { run } = require('../bin/fctl');

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-sort-'));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync.native(dir);
}

function make(dir, files) {
  for (const file of files) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, file);
  }
}

const listAll = (dir) => fs.readdirSync(dir, { recursive: true }).map((p) => p.split(path.sep).join('/')).sort();

test('kindFolder maps extensions to kind folders, case-insensitively, and falls back to Other', () => {
  assert.strictEqual(kindFolder('a.MP4'), 'Videos');
  assert.strictEqual(kindFolder('a.jpg'), 'Images');
  assert.strictEqual(kindFolder('a.pdf'), 'Documents');
  assert.strictEqual(kindFolder('a.zip'), 'Archives');
  assert.strictEqual(kindFolder('a.flac'), 'Audio');
  assert.strictEqual(kindFolder('setup.exe'), 'Installers');
  assert.strictEqual(kindFolder('a.xyz'), 'Other');
  assert.strictEqual(kindFolder('noext'), 'Other');
});

test('monthFolder is YYYY-MM in local time', () => {
  assert.strictEqual(monthFolder(new Date(2026, 10, 5)), '2026-11');
  assert.strictEqual(monthFolder(new Date(2026, 0, 31, 23, 59)), '2026-01');
});

test('sort-by kind --dry-run prints the plan and changes nothing', () => {
  const dir = tempDir();
  make(dir, ['a.mp4', 'b.pdf', 'c.zip', 'd.xyz']);
  const before = listAll(dir);
  const out = run(['sort-by', dir, '--by=kind', '--dry-run']);
  assert.deepStrictEqual(listAll(dir), before);
  assert.match(out, /\[Preview\] Move: a\.mp4 -> Videos/);
  assert.match(out, /Move: d\.xyz -> Other/);
});

test('sort-by kind moves the files and reports what went where', () => {
  const dir = tempDir();
  make(dir, ['a.mp4', 'b.pdf', 'sub/keep.mp4']);
  const out = run(['sort-by', dir, '--by=kind']);
  assert.match(out, /Move: a\.mp4 -> Videos/);
  assert.deepStrictEqual(listAll(dir), ['Documents', 'Documents/b.pdf', 'Videos', 'Videos/a.mp4', 'sub', 'sub/keep.mp4']);
});

test('sort-by month uses the modified time', () => {
  const dir = tempDir();
  make(dir, ['a.txt', 'b.txt']);
  fs.utimesSync(path.join(dir, 'a.txt'), new Date(2025, 2, 10), new Date(2025, 2, 10));
  fs.utimesSync(path.join(dir, 'b.txt'), new Date(2026, 10, 3), new Date(2026, 10, 3));
  run(['sort-by', dir, '--by=month']);
  assert.deepStrictEqual(listAll(dir), ['2025-03', '2025-03/a.txt', '2026-11', '2026-11/b.txt']);
});

test('a name clash keeps the file in place and reports it, never overwriting', () => {
  const dir = tempDir();
  make(dir, ['a.mp4', 'Videos/a.mp4']);
  fs.writeFileSync(path.join(dir, 'Videos', 'a.mp4'), 'original');
  const result = sortBy(dir, { by: 'kind' });
  assert.strictEqual(result.moved.length, 0);
  assert.strictEqual(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /already exists/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'Videos', 'a.mp4'), 'utf8'), 'original');
  assert.ok(fs.existsSync(path.join(dir, 'a.mp4')));
});

test('two files of the same name in a recursive run: the second stays', () => {
  const dir = tempDir();
  make(dir, ['x/a.mp4', 'y/a.mp4']);
  const result = sortBy(dir, { by: 'kind', recursive: true });
  assert.strictEqual(result.moved.length, 1);
  assert.strictEqual(result.skipped.length, 1);
  assert.strictEqual(listAll(dir).filter((p) => p.endsWith('.mp4')).length, 2);
});

test('only files directly in the target by default; --recursive takes subfolders too', () => {
  const dir = tempDir();
  make(dir, ['a.mp4', 'sub/b.mp4']);
  assert.strictEqual(sortBy(dir, { by: 'kind', dryRun: true }).moved.length, 1);
  assert.strictEqual(sortBy(dir, { by: 'kind', dryRun: true, recursive: true }).moved.length, 2);
  run(['sort-by', dir, '--by=kind', '--recursive']);
  assert.deepStrictEqual(listAll(dir), ['Videos', 'Videos/a.mp4', 'Videos/b.mp4', 'sub']);
});

test('a second run changes nothing (files already in their folder stay)', () => {
  const dir = tempDir();
  make(dir, ['a.mp4', 'b.pdf']);
  sortBy(dir, { by: 'kind', recursive: true });
  const again = sortBy(dir, { by: 'kind', recursive: true });
  assert.strictEqual(again.moved.length, 0);
  assert.strictEqual(again.stay, 2);
});

test('unfinished downloads, leftovers and folder metadata are not moved', () => {
  const dir = tempDir();
  make(dir, ['a.crdownload', 'b.part', '.fctl-old-1-2-3', 'desktop.ini', 'c.mp4']);
  const result = sortBy(dir, { by: 'kind' });
  assert.deepStrictEqual(result.moved.map((m) => m.name), ['c.mp4']);
  assert.strictEqual(result.skipped.length, 3);
  assert.ok(fs.existsSync(path.join(dir, 'desktop.ini')));
});

test('a link is left in place', () => {
  const dir = tempDir();
  make(dir, ['real.mp4']);
  try {
    fs.symlinkSync(path.join(dir, 'real.mp4'), path.join(dir, 'link.mp4'));
  } catch (err) {
    // Creating a symbolic link needs a privilege on Windows.
    if (err.code === 'EPERM') return;
    throw err;
  }
  const result = sortBy(dir, { by: 'kind' });
  assert.ok(result.skipped.some((s) => /link/.test(s.reason)));
  assert.ok(fs.lstatSync(path.join(dir, 'link.mp4')).isSymbolicLink());
});

test('a project folder is refused', () => {
  const dir = tempDir();
  make(dir, ['package.json', 'a.mp4']);
  assert.throws(() => sortBy(dir, { by: 'kind' }), /project folder/);
  assert.ok(fs.existsSync(path.join(dir, 'a.mp4')));
});

test('--by is required and must be kind or month', () => {
  const dir = tempDir();
  assert.throws(() => run(['sort-by', dir]), /--by=kind or --by=month/);
  assert.throws(() => run(['sort-by', dir, '--by=size']), /--by=kind or --by=month/);
  assert.throws(() => run(['sort-by', dir, '--by']), /Attach a value/);
});

test('--by and --recursive are refused on other commands', () => {
  const dir = tempDir();
  assert.throws(() => run(['flatten', dir, '--by=kind']), /--by can be used only with sort-by/);
  assert.throws(() => run(['flatten', dir, '--recursive']), /--recursive can be used only with sort-by, sort-docs, sort-photos/);
  assert.throws(() => run(['sort-by', dir, '--by=kind', '--force']), FcError);
});

test('planSortWith takes any rule: a nested folder and a stay decision', () => {
  const dir = tempDir();
  make(dir, ['a.txt', 'b.txt']);
  const plan = planSortWith(dir, (file) => (file.name === 'a.txt' ? { folder: '2026/2026-11' } : { stay: 'no date' }));
  assert.strictEqual(plan.moves.length, 1);
  assert.strictEqual(plan.moves[0].to, path.join(dir, '2026', '2026-11', 'a.txt'));
  assert.deepStrictEqual(plan.skipped.map((s) => s.reason), ['no date']);
});

test('--recursive leaves nested project and program folders whole', () => {
  const dir = tempDir();
  make(dir, ['proj/package.json', 'proj/logo.png', 'sub/node_modules/x/a.png', 'sub/ok.png']);
  const result = sortBy(dir, { by: 'kind', recursive: true });
  assert.deepStrictEqual(result.moved.map((m) => m.name), ['ok.png']);
  assert.strictEqual(result.skipped.length, 2);
  assert.ok(fs.existsSync(path.join(dir, 'proj', 'logo.png')));
  assert.ok(fs.existsSync(path.join(dir, 'sub', 'node_modules', 'x', 'a.png')));
});

test('a file already below its destination folder stays (no flattening on a second run)', () => {
  const dir = tempDir();
  make(dir, ['Videos/2020/a.mp4', 'Videos/b.mp4']);
  const result = sortBy(dir, { by: 'kind', recursive: true });
  assert.strictEqual(result.moved.length, 0);
  assert.strictEqual(result.stay, 2);
});

test('a file named like a destination folder is reported once and nothing is lost', () => {
  const dir = tempDir();
  make(dir, ['Videos', 'clip.mp4', 'doc.pdf']);
  const result = sortBy(dir, { by: 'kind' });
  // The file called Videos is itself an Other file, so it moves to Other/ and frees the name for the next run.
  assert.deepStrictEqual(result.moved.map((m) => m.name), ['doc.pdf', 'Videos']);
  assert.strictEqual(result.skipped.length, 1);
  assert.ok(result.skipped.some((s) => /Videos exists and is a file/.test(s.reason)));
  assert.ok(fs.existsSync(path.join(dir, 'clip.mp4')));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'Other', 'Videos'), 'utf8'), 'Videos');
});

test('a move that would make a path that is too long is skipped', () => {
  const dir = tempDir();
  make(dir, [`${'n'.repeat(240)}.mp4`]);
  const result = sortBy(dir, { by: 'kind', dryRun: true });
  assert.strictEqual(result.moved.length, 0);
  assert.match(result.skipped[0].reason, /too long/);
});

test('a rule that returns a path outside the target is refused', () => {
  const dir = tempDir();
  make(dir, ['a.txt']);
  const plan = planSortWith(dir, () => ({ folder: '../out' }));
  assert.strictEqual(plan.moves.length, 0);
  assert.strictEqual(plan.skipped.length, 1);
});

test('.ts files are not videos', () => {
  assert.strictEqual(kindFolder('app.ts'), 'Other');
  assert.strictEqual(kindFolder('clip.m2ts'), 'Videos');
});

// ---- sidecars go with their video (#426) ----

test('sort-by kind: a video and its subtitle and thumbnail end up in the same folder (#426)', () => {
  const dir = tempDir();
  make(dir, ['a.mp4', 'a.srt', 'a.en.srt', 'a.jpg', 'doc.pdf', 'x.jpg']);
  const result = sortBy(dir, { by: 'kind' });
  assert.deepStrictEqual(listAll(dir), ['Documents', 'Documents/doc.pdf', 'Images', 'Images/x.jpg', 'Videos', 'Videos/a.en.srt', 'Videos/a.jpg', 'Videos/a.mp4', 'Videos/a.srt']);
  assert.strictEqual(result.moved.length, 6);
  assert.match(formatSort(result), /Move: a\.srt -> Videos[\\/]a\.srt \(sidecar of a\.mp4\)/);
});

test('sort-by kind: a sidecar next to a video that is already in place stays with it (#426)', () => {
  const dir = tempDir();
  make(dir, ['Videos/a.mp4', 'Videos/a.srt']);
  const result = sortBy(dir, { by: 'kind' });
  assert.deepStrictEqual(listAll(dir), ['Videos', 'Videos/a.mp4', 'Videos/a.srt']);
  assert.strictEqual(result.moved.length, 0);
});

test('sort-by kind: a name clash on a sidecar leaves the video and all its sidecars in place (#426)', () => {
  const dir = tempDir();
  make(dir, ['a.mp4', 'a.srt', 'a.jpg', 'Videos/a.srt']);
  const result = sortBy(dir, { by: 'kind' });
  assert.deepStrictEqual(listAll(dir), ['Videos', 'Videos/a.srt', 'a.jpg', 'a.mp4', 'a.srt']);
  assert.strictEqual(result.moved.length, 0);
  assert.match(formatSort(result), /Skipped: a\.mp4 \(Left in place because Videos[\\/]a\.srt already exists/);
});

test('sort-by month: sidecars follow the video even when their own times differ (#426)', () => {
  const dir = tempDir();
  make(dir, ['a.mp4', 'a.srt']);
  fs.utimesSync(path.join(dir, 'a.mp4'), new Date(2026, 4, 5), new Date(2026, 4, 5));
  fs.utimesSync(path.join(dir, 'a.srt'), new Date(2020, 1, 5), new Date(2020, 1, 5));
  sortBy(dir, { by: 'month' });
  assert.deepStrictEqual(listAll(dir), ['2026-05', '2026-05/a.mp4', '2026-05/a.srt']);
});

// ---- undo removes the folders a sort created (#427) ----

test('undo of a sort puts the files back and removes the folders the sort created, but keeps folders that were there (#427)', () => {
  const dir = tempDir();
  make(dir, ['a.mp4', 'doc.pdf', 'Images/old.jpg', 'new.jpg']);
  run(['sort-by', dir, '--by=kind']);
  assert.deepStrictEqual(listAll(dir), ['Documents', 'Documents/doc.pdf', 'Images', 'Images/new.jpg', 'Images/old.jpg', 'Videos', 'Videos/a.mp4']);
  const report = run(['undo', `--target=${dir}`]);
  assert.match(report, /5 reversed, 0 not touched/);
  assert.deepStrictEqual(listAll(dir).filter((p) => !p.startsWith('.fctl-journal')), ['Images', 'Images/old.jpg', 'a.mp4', 'doc.pdf', 'new.jpg']);
});

test('undo of a recursive month sort removes nested folders too (#427)', () => {
  const dir = tempDir();
  make(dir, ['a/b.txt']);
  fs.utimesSync(path.join(dir, 'a', 'b.txt'), new Date(2026, 4, 5), new Date(2026, 4, 5));
  run(['sort-by', dir, '--by=month', '--recursive']);
  assert.ok(fs.existsSync(path.join(dir, '2026-05', 'b.txt')));
  run(['undo', `--target=${dir}`]);
  assert.deepStrictEqual(listAll(dir).filter((p) => !p.startsWith('.fctl-journal')), ['a', 'a/b.txt']);
});

test('a recursive sort leaves a portable program and a hidden folder whole, and an .exe beside a .dll in the target is still sorted (#471)', { skip: process.platform !== 'win32' && 'Windows attributes' }, () => {
  const dir = tempDir();
  make(dir, ['App/tool.exe', 'App/lib.dll', 'App/data.bin', 'App/res/icon.png', 'secret/b.mp4', 'sub/a.mp4', 'setup.exe', 'loose.dll']);
  childProcess.execFileSync('attrib', ['+h', path.join(dir, 'secret')]);
  const result = sortBy(dir, { by: 'kind', recursive: true });
  assert.deepStrictEqual(result.skipped.map((s) => [path.relative(dir, s.path), s.reason]).sort(), [
    ['App', 'Left whole because it is a program folder holding both executables and DLLs.'],
    ['secret', 'Left whole because it is a folder with the hidden attribute.'],
  ]);
  for (const name of ['App/tool.exe', 'App/lib.dll', 'App/data.bin', 'App/res/icon.png', 'secret/b.mp4', 'Videos/a.mp4', 'Installers/setup.exe', 'Other/loose.dll']) assert.ok(fs.existsSync(path.join(dir, name)), name);
});

// ---- no file is missing from the report (#470) ----

test('the sidecars of a video that stays are counted or listed (#470)', () => {
  const dir = tempDir();
  make(dir, ['Videos/a.mp4', 'Videos/a.srt', 'b.mp4', 'b.srt', 'Videos/b.srt']);
  const result = sortBy(dir, { by: 'kind', recursive: true });
  // Videos/a.mp4 with its a.srt is in place. Videos/b.srt has no video next to it, so it goes by its own kind.
  assert.strictEqual(result.stay, 2);
  assert.match(formatSort(result), /Skipped: b\.mp4 \(Left in place because .*b\.srt already exists/);
  assert.match(formatSort(result), /Skipped: b\.srt \(Left with its video b\.mp4\.\)/);
  assert.strictEqual(result.moved.length + result.skipped.length + result.stay, 5);
});

// ---- downloads of other tools (#469) ----

test('a file with a download marker next to it, and the marker itself, stay in place (#469)', () => {
  const dir = tempDir();
  make(dir, ['x.mp4', 'x.mp4.aria2', 'y.mkv.!qB', 'z.mp4', 'z.srt', 'z.srt.part', 'done.mp4', 'sub/s.mp4.download/s.mp4']);
  const before = listAll(dir).filter((name) => name !== 'done.mp4');
  const result = sortBy(dir, { by: 'kind', recursive: true });
  assert.deepStrictEqual(result.moved.map((move) => move.name), ['done.mp4']);
  assert.deepStrictEqual(listAll(dir).filter((name) => !name.startsWith('Videos')), before);
  const text = formatSort(result);
  assert.match(text, /Skipped: x\.mp4 \(Left in place because the download tool's marker file \(x\.mp4\.aria2\) is next to it/);
  for (const name of ['x.mp4.aria2', 'y.mkv.!qB', 'z.srt.part']) assert.ok(text.includes(`Skipped: ${name} (Left in place because it looks like an unfinished download.)`), name);
  assert.match(text, /Skipped: z\.mp4 \(Left in place because its sidecar file z\.srt may still be downloading\.\)/);
  assert.match(text, /s\.mp4 \(Left in place because it is inside the download tool's marker folder/);
});
