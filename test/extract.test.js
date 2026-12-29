'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { crc32 } = require('../src/crc32');
const childProcess = require('node:child_process');
// Archives removed with removeArchives must not reach the real Recycle Bin (#291). It is swapped before commands.js is imported.
const recycled = require('./fakeRecycleFiles').installFakeRecycleBin();
const { FcError } = require('../src/commands');
const { planExtractions, applyExtractions, extractArchives, formatExtractions } = require('../src/extract');
const { run } = require('../bin/fctl');

// The temporary folder is under the AppData of the real user folder and is refused as a protected path, so the user folder is swapped with a fake path.
test.mock.method(os, 'homedir', () => path.join(path.parse(os.tmpdir()).root, 'fc-no-such-home'));

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-extract-'));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync.native(dir);
}

// An uncompressed zip where the entry names and flags can be put in freely. It takes { name: content } or a list of { name, data, flags }.
function zipBuffer(entries) {
  const list = Array.isArray(entries) ? entries : Object.entries(entries).map(([name, data]) => ({ name, data }));
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data = '', flags = 0 } of list) {
    const body = Buffer.from(data);
    const nameBytes = Buffer.from(name);
    const crc = crc32(body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags | 0x800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags | 0x800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(list.length, 8);
  end.writeUInt16LE(list.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// A tar where the entry kind can be put in freely. It takes a list of { name, data, type, link }.
function tarBuffer(entries) {
  const blocks = [];
  for (const { name, data = '', type = '0', link = '' } of entries) {
    const header = Buffer.alloc(512);
    const body = Buffer.from(data);
    const octal = (value, width) => value.toString(8).padStart(width - 1, '0');
    header.write(name, 0);
    header.write(octal(0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(body.length, 12), 124);
    header.write(octal(0, 12), 136);
    header.fill(' ', 148, 156);
    header.write(type, 156);
    header.write(link, 157);
    header.write('ustar\0' + '00', 257, 'latin1');
    header.write(octal(header.reduce((sum, byte) => sum + byte, 0), 7), 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

function makeZip(dir, name, entries) {
  const full = path.join(dir, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, zipBuffer(entries));
  return full;
}

function tree(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/'))
    .sort();
}

const noTemp = (dir) => assert.deepStrictEqual(tree(dir).concat(fs.readdirSync(dir)).filter((name) => name.includes('.fctl-')), []);

test('압축 파일마다 이름이 같은 새 폴더에 풀고 압축 파일은 남긴다', () => {
  const dir = tempDir();
  makeZip(dir, 'a.zip', { 'video.mp4': 'A', 'sub/b.txt': 'B' });
  makeZip(dir, 'sub/c.ZIP', { 'c.txt': 'C' });
  const result = extractArchives(dir);
  assert.deepStrictEqual(tree(dir), ['a.zip', 'a/sub/b.txt', 'a/video.mp4', 'sub/c.ZIP', 'sub/c/c.txt'].sort());
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a', 'video.mp4'), 'utf8'), 'A');
  assert.deepStrictEqual(result.extracted.map((item) => [item.name, item.entries]), [['a', 2], ['c', 1]]);
  assert.strictEqual(result.failed.length, 0);
  noTemp(dir);
});

test('코드페이지에 있는 한글 이름의 압축 파일과 항목을 푼다', (t) => {
  // tar.exe cannot handle characters not in the code page, so this cannot be tested on English Windows.
  const codePage = childProcess.execFileSync('powershell.exe', ['-NoProfile', '-Command', '[Text.Encoding]::Default.CodePage'], { encoding: 'utf8' }).trim();
  if (codePage !== '949') return t.skip(`코드페이지 ${codePage}에서는 한글을 처리하지 못한다`);
  const dir = tempDir();
  makeZip(dir, '하위/압축.zip', { '영상.mp4': 'A' });
  const result = extractArchives(dir);
  assert.deepStrictEqual(result.failed, []);
  assert.deepStrictEqual(tree(dir), ['하위/압축.zip', '하위/압축/영상.mp4']);
});

test('tar 계열도 풀고 겹 확장자를 폴더 이름에 남기지 않는다', () => {
  const dir = tempDir();
  const source = tempDir();
  fs.writeFileSync(path.join(source, 'x.txt'), 'x');
  run(['zip', path.join(dir, 'b.tar.gz'), path.join(source, 'x.txt')]);
  run(['zip', path.join(dir, 'c.tar'), path.join(source, 'x.txt')]);
  const result = extractArchives(dir);
  assert.deepStrictEqual(result.failed, []);
  assert.deepStrictEqual(tree(dir), ['b.tar.gz', 'b/x.txt', 'c.tar', 'c/x.txt']);
});

test('.7z도 실제로 만들어 풀 수 있다', () => {
  const dir = tempDir();
  const source = tempDir();
  fs.mkdirSync(path.join(source, 'sub'));
  fs.writeFileSync(path.join(source, 'sub', 'x.txt'), 'x');
  run(['zip', path.join(dir, 'a.7z'), path.join(source, 'sub')]);
  const result = extractArchives(dir);
  assert.deepStrictEqual(result.failed, []);
  assert.deepStrictEqual(tree(dir), ['a.7z', 'a/sub/x.txt']);
});

test('이름에 /가 없는 폴더 항목을 파일로 세지 않고, 안쪽 하드링크는 파일로 센다', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.tar'), tarBuffer([
    { name: 'sub', type: '5' },
    { name: 'sub/x.txt', data: 'x' },
    { name: 'copy.txt', type: '1', link: 'sub/x.txt' },
  ]));
  const result = extractArchives(dir);
  assert.deepStrictEqual(result.failed, []);
  assert.deepStrictEqual(tree(dir), ['a.tar', 'a/copy.txt', 'a/sub/x.txt']);
});

test('백슬래시로 쓴 폴더 항목도 파일로 세지 않는다', () => {
  const dir = tempDir();
  makeZip(dir, 'a.zip', [{ name: 'sub\\' }, { name: 'sub\\x.txt', data: 'x' }]);
  const result = extractArchives(dir);
  assert.deepStrictEqual(result.failed, []);
  assert.deepStrictEqual(tree(dir), ['a.zip', 'a/sub/x.txt']);
});

test('링크와 장치 항목은 풀기 전에 거부하고, 타겟 밖을 가리키는 하드링크는 실패한다', () => {
  const dir = tempDir();
  const outside = tempDir();
  fs.writeFileSync(path.join(outside, 'o.txt'), '원본');
  fs.writeFileSync(path.join(dir, 'sym.tar'), tarBuffer([{ name: 'ln', type: '2', link: outside }, { name: 'ln/evil.txt', data: 'x' }]));
  fs.writeFileSync(path.join(dir, 'dev.tar'), tarBuffer([{ name: 'dev', type: '3' }]));
  fs.writeFileSync(path.join(dir, 'hard.tar'), tarBuffer([{ name: 'h.txt', type: '1', link: path.join(outside, 'o.txt') }]));
  for (const dryRun of [true, false]) {
    const result = extractArchives(dir, { dryRun });
    const reason = (name) => result.failed.find((item) => path.basename(item.archive) === name)?.reason;
    assert.match(reason('sym.tar'), /link or device/);
    assert.match(reason('dev.tar'), /link or device/);
    if (!dryRun) assert.match(reason('hard.tar'), /Could not extract/);
  }
  assert.deepStrictEqual(tree(outside), ['o.txt']);
  assert.strictEqual(fs.readFileSync(path.join(outside, 'o.txt'), 'utf8'), '원본');
  assert.deepStrictEqual(tree(dir), ['dev.tar', 'hard.tar', 'sym.tar']);
});

test('절대경로 항목은 새 폴더 안에 풀린다', () => {
  const dir = tempDir();
  const outside = tempDir();
  const evil = path.join(outside, 'evil.txt');
  makeZip(dir, 'abs.zip', { [evil.replaceAll(path.sep, '/')]: 'x' });
  makeZip(dir, 'unc.zip', { [`//localhost/${evil.replace(':', '$').replaceAll(path.sep, '/')}`]: 'x' });
  const result = extractArchives(dir);
  assert.deepStrictEqual(result.failed, []);
  assert.deepStrictEqual(tree(outside), []);
  assert.strictEqual(result.extracted.length, 2);
});

test('항목이 없는 파일은 실패로 보고하고 폴더를 만들지 않는다', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'zero.zip'), '');
  fs.writeFileSync(path.join(dir, 'blank.tar'), Buffer.alloc(1024));
  fs.writeFileSync(path.join(dir, 'zeros.zip'), Buffer.alloc(4096));
  fs.writeFileSync(path.join(dir, 'empty.zip'), zipBuffer([]));
  const result = extractArchives(dir);
  assert.strictEqual(result.extracted.length, 0);
  assert.strictEqual(result.failed.length, 4);
  for (const failure of result.failed) assert.match(failure.reason, /no entries/);
  assert.deepStrictEqual(tree(dir), ['blank.tar', 'empty.zip', 'zero.zip', 'zeros.zip']);
  assert.deepStrictEqual(fs.readdirSync(dir).length, 4);
});

test('푸는 동안 같은 이름의 파일이 생기면 덮어쓰지 않고 실패한다', (t) => {
  const dir = tempDir();
  makeZip(dir, 'a.zip', { 'x.txt': 'x' });
  const readdirSync = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (p, options) => {
    if (String(p).includes('.fctl-new') && options?.recursive) fs.writeFileSync(path.join(dir, 'a'), '사용자 파일');
    return readdirSync(p, options);
  });
  const result = extractArchives(dir);
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /the name already exists/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a'), 'utf8'), '사용자 파일');
  assert.deepStrictEqual(tree(dir), ['a', 'a.zip']);
  noTemp(dir);
});

test('풀면 특별한 폴더 이름이 되는 압축 파일은 건너뛴다', () => {
  const dir = tempDir();
  for (const name of ['.git.zip', '$RECYCLE.BIN.zip', 'System Volume Information.zip']) makeZip(dir, name, { 'x.txt': 'x' });
  const result = extractArchives(dir);
  assert.strictEqual(result.extracted.length, 0);
  assert.strictEqual(result.skipped.length, 3);
  for (const item of result.skipped) assert.match(item.reason, /special name/);
  assert.strictEqual(fs.readdirSync(dir).length, 3);
});

test('압축 파일이 아니면 보고하지 않고, 확장자뿐인 이름은 압축 파일로 보지 않는다', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  fs.writeFileSync(path.join(dir, '.zip'), 'x');
  const result = extractArchives(dir);
  assert.deepStrictEqual([result.extracted.length, result.skipped.length, result.failed.length], [0, 0, 0]);
});

test('같은 이름이 있으면 합치지 않고 건너뛰어 다시 실행해도 또 풀지 않는다', () => {
  const dir = tempDir();
  makeZip(dir, 'a.zip', { 'new.txt': 'new' });
  fs.mkdirSync(path.join(dir, 'a'));
  fs.writeFileSync(path.join(dir, 'a', 'old.txt'), 'old');
  makeZip(dir, 'file.zip', { 'x.txt': 'x' });
  fs.writeFileSync(path.join(dir, 'file'), '파일');
  makeZip(dir, 'once.zip', { 'x.txt': 'x' });
  const first = extractArchives(dir);
  assert.deepStrictEqual(first.extracted.map((item) => item.name), ['once']);
  assert.strictEqual(first.skipped.length, 2);
  assert.match(first.skipped[0].reason, /the name already exists/);
  assert.deepStrictEqual(tree(path.join(dir, 'a')), ['old.txt']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'file'), 'utf8'), '파일');
  const second = extractArchives(dir);
  assert.strictEqual(second.extracted.length, 0);
  assert.strictEqual(second.skipped.length, 3);
});

test('같은 폴더 이름이 되는 압축 파일 둘은 앞의 것만 푼다', () => {
  const dir = tempDir();
  makeZip(dir, 'a.zip', { 'z.txt': 'z' });
  fs.writeFileSync(path.join(dir, 'A.tar'), 'x');
  const result = extractArchives(dir, { dryRun: true });
  assert.strictEqual(result.extracted.length + result.failed.length, 1);
  assert.strictEqual(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /the name already exists/);
});

test('풀려 나온 압축 파일은 다시 풀지 않는다', () => {
  const dir = tempDir();
  makeZip(dir, 'outer.zip', { 'inner.zip': zipBuffer({ 'x.txt': 'x' }) });
  extractArchives(dir);
  assert.deepStrictEqual(tree(dir), ['outer.zip', 'outer/inner.zip']);
});

test('깨진 압축 파일은 실패로 보고하고 나머지를 계속하며 폴더를 남기지 않는다', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'bad.zip'), 'not a zip');
  makeZip(dir, 'good.zip', { 'x.txt': 'x' });
  const result = extractArchives(dir);
  assert.deepStrictEqual(result.extracted.map((item) => item.name), ['good']);
  assert.match(result.failed[0].reason, /Could not extract.*tar exit code/);
  assert.deepStrictEqual(tree(dir), ['bad.zip', 'good.zip', 'good/x.txt']);
  assert.ok(!fs.existsSync(path.join(dir, 'bad')));
  noTemp(dir);
});

test('타겟 밖을 가리키는 항목이 있으면 전체를 실패시키고 일부만 풀린 폴더를 남기지 않는다', () => {
  const dir = tempDir();
  const parent = path.dirname(dir);
  const evil = `fc-evil-${path.basename(dir)}.txt`;
  makeZip(dir, 'evil.zip', { [`../${evil}`]: 'x', [`a/../../${evil}`]: 'y', 'good.txt': 'g' });
  const result = extractArchives(dir);
  assert.strictEqual(result.extracted.length, 0);
  assert.strictEqual(result.failed.length, 1);
  assert.deepStrictEqual(tree(dir), ['evil.zip']);
  assert.ok(!fs.existsSync(path.join(parent, evil)));
  assert.ok(!fs.existsSync(path.join(dir, evil)));
});

test('대소문자만 다르거나 같은 이름의 항목이 겹치면 실패로 보고한다', () => {
  const dir = tempDir();
  makeZip(dir, 'case.zip', [{ name: 'same.txt', data: '1' }, { name: 'SAME.txt', data: '2' }]);
  makeZip(dir, 'dup.zip', [{ name: 'same.txt', data: '1' }, { name: 'same.txt', data: '2' }]);
  const result = extractArchives(dir);
  assert.strictEqual(result.extracted.length, 0);
  assert.strictEqual(result.failed.length, 2);
  assert.match(result.failed[0].reason, /listing 2, result 1/);
  assert.deepStrictEqual(tree(dir), ['case.zip', 'dup.zip']);
});

test('Windows에서 다르게 해석되는 이름이 나오면 결과로 내놓지 않고 지운다', () => {
  const dir = tempDir();
  makeZip(dir, 'device.zip', { 'con.txt': 'x' });
  makeZip(dir, 'dot.zip', { 'dot.txt.': 'x' });
  makeZip(dir, 'space.zip', { 'sub /a.txt': 'x' });
  const result = extractArchives(dir);
  assert.strictEqual(result.extracted.length, 0);
  assert.strictEqual(result.failed.length, 3);
  // A folder whose name ends in a space fails in tar.exe first.
  assert.deepStrictEqual(result.failed.map((failure) => /interpreted differently on Windows/.test(failure.reason)), [true, true, false]);
  assert.deepStrictEqual(tree(dir), ['device.zip', 'dot.zip', 'space.zip']);
});

test('암호가 걸린 압축 파일은 묻지 않고 실패로 보고한다', () => {
  const dir = tempDir();
  makeZip(dir, 'secret.zip', [{ name: 'secret.txt', data: 'xxxxxxxxxxxxxxxx', flags: 1 }]);
  const result = extractArchives(dir);
  assert.match(result.failed[0].reason, /encrypted/);
  assert.deepStrictEqual(tree(dir), ['secret.zip']);
});

test('풀린 결과에 링크가 있으면 결과로 내놓지 않는다', (t) => {
  const dir = tempDir();
  const outside = tempDir();
  fs.writeFileSync(path.join(outside, 'o.txt'), 'o');
  makeZip(dir, 'a.zip', { 'x.txt': 'x' });
  const renameSync = t.mock.method(fs, 'renameSync');
  const realReaddir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (p, options) => {
    if (String(p).includes('.fctl-new') && options?.recursive && !fs.existsSync(path.join(String(p), 'lnk'))) fs.symlinkSync(outside, path.join(String(p), 'lnk'), 'junction');
    return realReaddir(p, options);
  });
  const result = extractArchives(dir);
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /contains a link/);
  assert.strictEqual(renameSync.mock.callCount(), 0);
  assert.deepStrictEqual(tree(outside), ['o.txt']);
  assert.deepStrictEqual(tree(dir), ['a.zip']);
});

test('임시 폴더를 지우지 못하면 그 경로를 알린다', (t) => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'bad.zip'), zipBuffer({ 'a.txt': 'x' }));
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  t.mock.method(fs, 'rmSync', () => {
    throw Object.assign(new Error('busy'), { code: 'EPERM' });
  });
  const result = extractArchives(dir);
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /Could not delete the temporary folder.*EPERM/);
  fs.rmSync(path.join(dir, fs.readdirSync(dir).find((name) => name.startsWith('.fctl-new'))), { recursive: true });
});

test('이름 변경이 실패하면 임시 폴더를 지우고 사유를 알린다', (t) => {
  const dir = tempDir();
  makeZip(dir, 'a.zip', { 'x.txt': 'x' });
  makeZip(dir, 'b.zip', { 'y.txt': 'y' });
  const renameSync = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(String(to)) === 'a') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return renameSync(from, to);
  });
  const result = extractArchives(dir);
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /EBUSY/);
  assert.deepStrictEqual(result.extracted.map((item) => item.name), ['b']);
  assert.deepStrictEqual(tree(dir), ['a.zip', 'b.zip', 'b/y.txt']);
  noTemp(dir);
});

test('계획 뒤에 압축 파일이나 대상이 바뀌면 그 파일만 실패한다', () => {
  const dir = tempDir();
  const outside = tempDir();
  makeZip(outside, 'o.zip', { 'evil.txt': 'x' });
  for (const name of ['gone', 'folder', 'link', 'taken', 'ok']) makeZip(dir, `${name}.zip`, { 'x.txt': 'x' });
  makeZip(dir, 'sub/p.zip', { 'x.txt': 'x' });
  makeZip(dir, 'other/p.zip', { 'y.txt': 'y' });
  const plan = planExtractions(dir);
  fs.rmSync(path.join(dir, 'gone.zip'));
  fs.rmSync(path.join(dir, 'folder.zip'));
  fs.mkdirSync(path.join(dir, 'folder.zip'));
  fs.rmSync(path.join(dir, 'link.zip'));
  fs.symlinkSync(outside, path.join(dir, 'link.zip'), 'junction');
  fs.mkdirSync(path.join(dir, 'taken'));
  fs.rmSync(path.join(dir, 'sub'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'other'), path.join(dir, 'sub'), 'junction');
  const result = applyExtractions(plan);
  assert.deepStrictEqual(result.extracted.map((item) => path.relative(dir, item.dest)).sort(), ['ok', path.join('other', 'p')]);
  assert.strictEqual(result.failed.length, 5);
  assert.ok(result.failed.some((item) => /The path changed after planning/.test(item.reason)));
  assert.ok(result.failed.some((item) => /No longer a file after planning/.test(item.reason)));
  assert.ok(result.failed.some((item) => /the name already exists/.test(item.reason)));
  assert.deepStrictEqual(tree(outside), ['o.zip']);
  assert.deepStrictEqual(tree(path.join(dir, 'taken')), []);
});

test('잔여물, 시스템 폴더, 저장소 안의 압축 파일과 링크는 풀지 않고 보고한다', () => {
  const dir = tempDir();
  const outside = tempDir();
  makeZip(outside, 'o.zip', { 'x.txt': 'x' });
  const files = ['.fctl-old-1-2-0/a.zip', '$RECYCLE.BIN/b.zip', '.git/c.zip'];
  for (const file of files) makeZip(dir, file, { 'x.txt': 'x' });
  fs.symlinkSync(outside, path.join(dir, 'link.zip'), 'junction');
  fs.symlinkSync(outside, path.join(dir, 'folder'), 'junction');
  const result = extractArchives(dir);
  assert.strictEqual(result.extracted.length, 0);
  assert.strictEqual(result.skipped.length, 5);
  assert.deepStrictEqual(tree(outside), ['o.zip']);
  assert.deepStrictEqual(tree(path.join(dir, '.git')), ['c.zip']);
});

test('끝이 점이 되는 폴더 이름은 건너뛴다', () => {
  const dir = tempDir();
  makeZip(dir, 'a..zip', { 'x.txt': 'x' });
  const result = extractArchives(dir);
  assert.strictEqual(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /interpreted differently on Windows/);
  assert.deepStrictEqual(tree(dir), ['a..zip']);
});

test('미리보기는 아무것도 만들지 않고 항목 수와 깨진 파일을 보여 준다', () => {
  const dir = tempDir();
  makeZip(dir, 'a.zip', { 'x.txt': 'x', 'y.txt': 'y' });
  fs.writeFileSync(path.join(dir, 'bad.zip'), 'not a zip');
  const result = extractArchives(dir, { dryRun: true });
  assert.deepStrictEqual(tree(dir), ['a.zip', 'bad.zip']);
  assert.ok(!fs.existsSync(path.join(dir, 'a')));
  assert.strictEqual(result.failed.length, 1);
  assert.match(formatExtractions(result), /\[Preview\] Extract: a\.zip -> a \(2 items\)/);
  assert.match(formatExtractions(result), /\[Preview\] Extract 1, skipped 0, failed 1/);
});

test('보호 경로는 거부한다', () => {
  assert.throws(() => extractArchives(process.env.SystemRoot ?? 'C:\\Windows'), FcError);
});

test('extract-all 명령은 결과를 보여 주고 실패가 있으면 오류로 끝낸다', () => {
  const dir = tempDir();
  makeZip(dir, 'a.zip', { 'x.txt': 'x' });
  assert.match(run(['extract-all', dir, '--dry-run']), /\[Preview\] Extract 1/);
  assert.match(run(['extract-all', dir]), /Extract: a\.zip -> a \(1 items\)\nExtract 1, skipped 0, failed 0/);
  fs.writeFileSync(path.join(dir, 'bad.zip'), 'not a zip');
  assert.throws(() => run(['extract-all', dir]), (err) => err instanceof FcError && /^1 archive could not be processed\./.test(err.message) && /Failed: bad\.zip/.test(err.output));
});

test('extract-all 명령은 잘못된 인자를 거부한다', () => {
  const dir = tempDir();
  assert.throws(() => run(['extract-all']), /Usage/);
  assert.throws(() => run(['extract-all', dir, 'more']), /Only one target/);
  assert.throws(() => run(['extract-all', 'C:']), /drive letter/);
  assert.throws(() => run(['extract-all', dir, '--force']), /--force/);
  assert.throws(() => run(['extract-all', dir, '--permanent']), /--permanent/);
});

test('extract-all은 풀린 크기가 남은 공간보다 큰 압축 파일을 미리보기와 실제 모두 풀지 않고 실패로 알린다 (#77)', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'huge.zip'), '#mtree\nbig type=file size=99999999999999\n');
  fs.writeFileSync(path.join(dir, 'ok.zip'), zipBuffer({ 'a.txt': 'A' }));
  for (const dryRun of [true, false]) {
    const result = extractArchives(dir, { dryRun, removeArchives: true });
    assert.deepStrictEqual(result.failed.map((item) => path.basename(item.archive)), ['huge.zip'], `dryRun ${dryRun}`);
    assert.match(result.failed[0].reason, /Extracting would take about 90\.9TB/);
    assert.deepStrictEqual(result.extracted.map((item) => item.name), ['ok']);
    if (!dryRun) assert.strictEqual(fs.readFileSync(path.join(dir, 'ok', 'a.txt'), 'utf8'), 'A');
  }
  // An archive that could not be extracted is not deleted, and the temporary folder is not left either.
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['huge.zip', 'ok']);
  assert.ok(recycled.includes(path.join(dir, 'ok.zip')), 'the extracted archive went to the (fake) Recycle Bin');
});

test('an extraction lists the archive with tar twice (details and names), not once per check (#326)', () => {
  const dir = tempDir();
  makeZip(dir, 'a.zip', { 'video.mp4': 'A', 'sub/b.txt': 'B' });
  const exec = test.mock.method(childProcess, 'execFileSync');
  try {
    const result = extractArchives(dir);
    assert.strictEqual(result.failed.length, 0);
    const listings = exec.mock.calls.map((call) => call.arguments[1]).filter((args) => args.some((arg) => arg === '-tvf' || arg === '-tf'));
    assert.deepStrictEqual(listings.map((args) => args[0]).sort(), ['-tf', '-tvf']);
  } finally {
    exec.mock.restore();
  }
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a', 'video.mp4'), 'utf8'), 'A');
});
