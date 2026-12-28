'use strict';

const test = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { unzip } = require('../src/commands');
const { extractArchives, formatExtractions } = require('../src/extract');
const { markExtracted } = require('../src/zoneMark');

// The temporary folder is under the AppData of the real user folder and is refused as a protected path, so the user folder is swapped with a fake path.
test.mock.method(os, 'homedir', () => path.join(path.parse(os.tmpdir()).root, 'fc-no-such-home'));

const skip = process.platform !== 'win32' && 'Zone.Identifier streams are a Windows (NTFS) feature';
const MARK = '[ZoneTransfer]\r\nZoneId=3\r\n';
const markOf = (file) => {
  try {
    return fs.readFileSync(`${file}:Zone.Identifier`, 'utf8');
  } catch {
    return null;
  }
};

// A folder with a zip of a.txt and sub/b.txt. The zip is marked as downloaded unless told otherwise.
function fixture({ marked = true } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-mark-')));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  fs.mkdirSync(path.join(source, 'sub'), { recursive: true });
  for (const name of ['a.txt', 'sub/b.txt']) fs.writeFileSync(path.join(source, name), name);
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const archive = path.join(work, 'pack.zip');
  const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
  childProcess.execFileSync(tar, ['-a', '-cf', archive, '-C', source, 'a.txt', 'sub']);
  if (marked) fs.writeFileSync(`${archive}:Zone.Identifier`, MARK);
  return { work, archive };
}

test('unzip marks what it extracts and leaves the files that were there', { skip }, () => {
  const { work, archive } = fixture();
  const dest = path.join(work, 'out');
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, 'mine.txt'), 'mine');
  const report = unzip(archive, dest);
  for (const name of ['a.txt', 'sub/b.txt']) assert.strictEqual(markOf(path.join(dest, name)), MARK, name);
  assert.strictEqual(markOf(path.join(dest, 'mine.txt')), null);
  assert.doesNotMatch(report, /Warning/);
});

test('extract-all marks what it extracts, and the time from the archive stays', { skip }, () => {
  const { work } = fixture();
  const result = extractArchives(work);
  assert.deepStrictEqual(result.failed, []);
  assert.strictEqual(markOf(path.join(work, 'pack', 'sub', 'b.txt')), MARK);
  const source = fs.statSync(path.join(work, '..', 'source', 'a.txt')).mtimeMs;
  assert.ok(Math.abs(fs.statSync(path.join(work, 'pack', 'a.txt')).mtimeMs - source) <= 2000);
});

test('an archive without the mark extracts as before', { skip }, () => {
  const { work, archive } = fixture({ marked: false });
  unzip(archive, path.join(work, 'out'));
  assert.strictEqual(markOf(path.join(work, 'out', 'a.txt')), null);
});

test('the report says when the mark cannot be written, and the files are still extracted', { skip }, (t) => {
  const { work, archive } = fixture();
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    if (String(file).endsWith(':Zone.Identifier')) throw Object.assign(new Error('no streams here'), { code: 'EINVAL' });
    return write(file, ...rest);
  });
  assert.match(unzip(archive, path.join(work, 'out')), /Warning: 2 extracted file\(s\) could not be marked/);
  const result = extractArchives(work);
  assert.match(formatExtractions(result), /Warning: pack: 2 extracted file\(s\) could not be marked/);
  assert.ok(fs.existsSync(path.join(work, 'pack', 'a.txt')));
});

test('a read-only file is marked and stays read-only', { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-mark-'));
  const file = path.join(dir, 'ro.txt');
  t.after(() => {
    fs.chmodSync(file, 0o666);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(file, 'x');
  fs.chmodSync(file, 0o444);
  assert.strictEqual(markExtracted(dir, Buffer.from(MARK), new Map()), 0);
  assert.strictEqual(markOf(file), MARK);
  assert.strictEqual(fs.statSync(file).mode & 0o200, 0);
});
