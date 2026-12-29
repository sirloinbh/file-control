'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FcError } = require('../src/commands');
const { planNormalize, applyNormalize, normalizeFiles, formatNormalize } = require('../src/normalizeFiles');
const { run } = require('../bin/fctl');

// The temporary folder is under the AppData of the real user folder and is refused as a protected path, so the user folder is swapped with a fake path.
test.mock.method(os, 'homedir', () => path.join(path.parse(os.tmpdir()).root, 'fc-no-such-home'));

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-norm-'));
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

// A list with the real spelling as it is. It is read with readdir to see whether the case changed.
function tree(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/'))
    .sort();
}

test('대문자 번호를 앞으로 옮기고 내용과 폴더는 그대로 둔다', () => {
  const dir = tempDir();
  make(dir, ['영상 ABC-123.mp4', 'sub/끝_XYZ-999.mkv', 'sub/그대로.txt']);
  const result = normalizeFiles(dir);
  assert.deepStrictEqual(tree(dir), ['ABC-123 영상.mp4', 'sub/XYZ-999 끝.mkv', 'sub/그대로.txt']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123 영상.mp4'), 'utf8'), '영상 ABC-123.mp4');
  assert.strictEqual(result.renamed.length, 2);
});

test('소문자 말은 기본으로 바꾸지 않고 보고하며, 옵션을 주면 바꾼다', () => {
  const dir = tempDir();
  make(dir, ['영상 abc-123.mp4', 'trip-2023.mp4']);
  const result = normalizeFiles(dir);
  assert.deepStrictEqual(tree(dir), ['trip-2023.mp4', '영상 abc-123.mp4']);
  assert.deepStrictEqual(result.inferred.map((item) => item.name).sort(), ['ABC-123 영상.mp4', 'TRIP-2023.mp4']);
  assert.match(formatNormalize(result), /Left as is because it is a lowercase word: trip-2023\.mp4 -> TRIP-2023\.mp4/);
  normalizeFiles(dir, { includeLowercase: true });
  assert.deepStrictEqual(tree(dir), ['ABC-123 영상.mp4', 'TRIP-2023.mp4']);
});

test('대소문자만 바뀌는 이름도 임시 이름을 거쳐 바꾼다', (t) => {
  const dir = tempDir();
  make(dir, ['abc-123.mp4']);
  const renameSync = t.mock.method(fs, 'renameSync');
  const linkSync = t.mock.method(fs, 'linkSync');
  const result = normalizeFiles(dir, { includeLowercase: true });
  const steps = [renameSync.mock.callCount(), linkSync.mock.callCount()];
  t.mock.restoreAll();
  assert.deepStrictEqual(result.failed, []);
  assert.deepStrictEqual(fs.readdirSync(dir), ['ABC-123.mp4']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123.mp4'), 'utf8'), 'abc-123.mp4');
  // It uses rename once for the temporary name and the non-overwriting hard-link move (#73) once for the new name.
  assert.deepStrictEqual(steps, [1, 1]);
});

// It makes deleting the original name of the temporary name (.fctl-new) fail. Like a locked file, the hard link is made and only the deletion fails.
function lockMiddle(t, times) {
  const unlinkSync = fs.unlinkSync;
  let count = 0;
  t.mock.method(fs, 'unlinkSync', (p) => {
    if (path.basename(p).startsWith('.fctl-new') && count++ < times) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return unlinkSync(p);
  });
}

test('대소문자 변경이 중간에 실패하면 원래 이름으로 되돌린다', (t) => {
  const dir = tempDir();
  make(dir, ['abc-123.mp4']);
  lockMiddle(t, 1);
  const result = normalizeFiles(dir, { includeLowercase: true });
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /EBUSY/);
  assert.deepStrictEqual(fs.readdirSync(dir), ['abc-123.mp4']);
});

test('되돌리지도 못하면 임시 이름을 알린다', (t) => {
  const dir = tempDir();
  make(dir, ['abc-123.mp4']);
  lockMiddle(t, Infinity);
  const result = normalizeFiles(dir, { includeLowercase: true });
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /could not restore it either.*\.fctl-new/);
  const left = fs.readdirSync(dir).find((name) => name.startsWith('.fctl-new'));
  assert.strictEqual(fs.readFileSync(path.join(dir, left), 'utf8'), 'abc-123.mp4');
});

test('대소문자 변경 중 원래 이름에 다른 파일이 생기면 덮어쓰지 않고 임시 이름을 알린다', (t) => {
  const dir = tempDir();
  make(dir, ['abc-123.mp4']);
  const renameSync = fs.renameSync;
  let count = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    renameSync(from, to);
    count += 1;
    if (count === 1) fs.writeFileSync(path.join(dir, 'abc-123.mp4'), '다른 프로그램');
  });
  const result = normalizeFiles(dir, { includeLowercase: true });
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /could not restore it either.*\.fctl-new/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'abc-123.mp4'), 'utf8'), '다른 프로그램');
  const left = fs.readdirSync(dir).find((name) => name.startsWith('.fctl-new'));
  assert.strictEqual(fs.readFileSync(path.join(dir, left), 'utf8'), 'abc-123.mp4');
});

test('대소문자 변경 중 자리표시에 내용이 생기면 그 내용을 지우지 않는다', (t) => {
  const dir = tempDir();
  make(dir, ['abc-123.mp4']);
  // On a drive that cannot make hard links (FAT32, exFAT, and so on), it moves with the method that first creates an empty placeholder.
  t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('not supported'), { code: 'EPERM' });
  });
  const renameSync = fs.renameSync;
  let count = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    count += 1;
    if (count === 2) {
      fs.writeFileSync(to, '다른 프로그램');
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return renameSync(from, to);
  });
  const result = normalizeFiles(dir, { includeLowercase: true });
  t.mock.restoreAll();
  assert.doesNotMatch(result.failed[0].reason, /undefined/);
  assert.match(result.failed[0].reason, /could not restore it either/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123.mp4'), 'utf8'), '다른 프로그램');
});

test('대소문자 변경 중 끊어진 정션이 생겨도 타겟 밖에 만들지 않는다', (t) => {
  const dir = tempDir();
  const outside = tempDir();
  make(dir, ['abc-123.mp4']);
  const gone = path.join(outside, 'gone');
  const renameSync = fs.renameSync;
  let count = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    renameSync(from, to);
    count += 1;
    if (count === 1) {
      fs.mkdirSync(gone);
      fs.symlinkSync(gone, path.join(dir, 'ABC-123.mp4'), 'junction');
      fs.rmdirSync(gone);
    }
  });
  const result = normalizeFiles(dir, { includeLowercase: true });
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /could not restore it either/);
  assert.deepStrictEqual(fs.readdirSync(outside), []);
  const left = fs.readdirSync(dir).find((name) => name.startsWith('.fctl-new'));
  assert.ok(left);
});

test('그리스 문자처럼 대소문자 변환이 문맥을 타는 이름의 겹침도 잡는다', () => {
  const dir = tempDir();
  make(dir, ['[ABC-123] ΑΣ 제목.mp4', '_ABC-123_ ασ 제목.mp4']);
  const result = normalizeFiles(dir);
  assert.strictEqual(result.renamed.length, 0);
  assert.deepStrictEqual(result.failed, []);
  assert.strictEqual(result.conflicts.length, 2);
});

test('저장소가 들어 있거나 타겟이 저장소 폴더 안이면 전체를 거부한다', () => {
  const rejected = /Not handled because it (contains|is inside) a repository/;
  const dir = tempDir();
  make(dir, ['repo/.git/refs/heads/ABC-123-fix', '영상 ABC-123.mp4']);
  assert.throws(() => normalizeFiles(dir), rejected);
  assert.throws(() => normalizeFiles(path.join(dir, 'repo', '.git')), rejected);
  const bare = tempDir();
  make(bare, ['backup.git/HEAD', 'backup.git/refs/heads/ABC-123-fix', '영상 ABC-123.mp4']);
  fs.mkdirSync(path.join(bare, 'backup.git', 'objects'));
  assert.throws(() => normalizeFiles(bare), rejected);
  assert.throws(() => normalizeFiles(path.join(bare, 'backup.git')), rejected);
  assert.ok(fs.existsSync(path.join(bare, '영상 ABC-123.mp4')));
});

test('저장소 작업 트리의 일반 하위 폴더는 바꾼다', () => {
  const dir = tempDir();
  make(dir, ['work/.git/HEAD', 'work/.git/refs/heads/main', 'work/src/영상 ABC-123.mp4']);
  fs.mkdirSync(path.join(dir, 'work', '.git', 'objects'));
  normalizeFiles(path.join(dir, 'work', 'src'));
  assert.deepStrictEqual(tree(path.join(dir, 'work', 'src')), ['ABC-123 영상.mp4']);
});

test('HEAD 표기가 소문자인 베어 저장소도 거부한다', { skip: process.platform !== 'win32' }, () => {
  const dir = tempDir();
  make(dir, ['backup.git/head', 'backup.git/refs/heads/ABC-123-fix', '영상 ABC-123.mp4']);
  fs.mkdirSync(path.join(dir, 'backup.git', 'objects'));
  assert.throws(() => normalizeFiles(dir), /Not handled because it (contains|is inside) a repository/);
  assert.ok(fs.existsSync(path.join(dir, '영상 ABC-123.mp4')));
});

test('결과 이름이 다른 파일의 8.3 짧은 이름과 겹치면 바꾸지 않고 보고한다', (t) => {
  const dir = tempDir();
  make(dir, ['[ABC-123].mp4', 'ABC-123 긴 이름.mp4']);
  // 8.3 names may be turned off depending on the drive setting, so it imitates the behavior where a short name resolves to a long name.
  const long = (p) => (path.basename(p) === 'ABC-123.mp4' ? path.join(dir, 'ABC-123 긴 이름.mp4') : p);
  const { lstatSync } = fs;
  const native = fs.realpathSync.native;
  t.mock.method(fs, 'lstatSync', (p, ...rest) => lstatSync(long(p), ...rest));
  t.mock.method(fs.realpathSync, 'native', (p, ...rest) => native(long(p), ...rest));
  const result = normalizeFiles(dir);
  t.mock.restoreAll();
  assert.deepStrictEqual(result.renamed, []);
  assert.deepStrictEqual(result.conflicts.map((item) => item.reason), ['The name already exists.']);
  assert.ok(fs.existsSync(path.join(dir, '[ABC-123].mp4')));
});

test('결과가 다른 결과와 겹치면 어느 쪽도 바꾸지 않고 보고한다', () => {
  const dir = tempDir();
  const files = ['[ABC-123].mp4', '_ABC-123_.mp4', 'sub/[ABC-123].mp4', '영상 XYZ-999.mp4'];
  make(dir, files);
  const result = normalizeFiles(dir);
  assert.deepStrictEqual(tree(dir), ['XYZ-999 영상.mp4', '[ABC-123].mp4', '_ABC-123_.mp4', 'sub/ABC-123.mp4'].sort());
  assert.strictEqual(result.conflicts.length, 2);
  assert.match(result.conflicts[0].reason, /Another file would get the same name/);
});

test('결과가 기존 파일이나 폴더와 겹치면 덮어쓰지 않고 보고한다', () => {
  const dir = tempDir();
  make(dir, ['[ABC-123].mp4', 'ABC-123.mp4', '[XYZ-999].mkv', 'xyz-999.MKV', '[DEF-456]']);
  fs.mkdirSync(path.join(dir, 'DEF-456'));
  const result = normalizeFiles(dir);
  assert.strictEqual(result.renamed.length, 0);
  assert.strictEqual(result.conflicts.length, 3);
  for (const item of result.conflicts) assert.match(item.reason, /The name already exists/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123.mp4'), 'utf8'), 'ABC-123.mp4');
  assert.strictEqual(fs.readFileSync(path.join(dir, '[ABC-123].mp4'), 'utf8'), '[ABC-123].mp4');
});

test('계획 뒤에 이름이 차면 덮어쓰지 않고 실패로 보고하고 나머지를 계속한다', () => {
  const dir = tempDir();
  make(dir, ['[ABC-123].mp4', '[XYZ-999].mp4']);
  const plan = planNormalize(dir);
  fs.writeFileSync(path.join(dir, 'ABC-123.mp4'), '새 내용');
  const result = applyNormalize(plan);
  assert.match(result.failed[0].reason, /the name already exists/);
  assert.strictEqual(result.renamed.length, 1);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123.mp4'), 'utf8'), '새 내용');
  assert.ok(fs.existsSync(path.join(dir, '[ABC-123].mp4')));
});

test('계획 뒤에 원본이나 부모가 바뀌면 그 파일만 실패하고 타겟 밖을 바꾸지 않는다', () => {
  const dir = tempDir();
  const outside = tempDir();
  make(outside, ['[ABC-123].mp4']);
  make(dir, ['sub/[ABC-123].mp4', '[GONE-111].mp4', '[DIR-222].mp4', '[OK-333].mp4']);
  const plan = planNormalize(dir);
  fs.rmSync(path.join(dir, 'sub'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'sub'), 'junction');
  fs.rmSync(path.join(dir, '[GONE-111].mp4'));
  fs.rmSync(path.join(dir, '[DIR-222].mp4'));
  fs.mkdirSync(path.join(dir, '[DIR-222].mp4'));
  const result = applyNormalize(plan);
  assert.deepStrictEqual(result.renamed.map((item) => item.name), ['OK-333.mp4']);
  assert.strictEqual(result.failed.length, 3);
  assert.deepStrictEqual(fs.readdirSync(outside), ['[ABC-123].mp4']);
});

test('잔여물, 시스템 폴더, 링크는 바꾸지 않고 보고한다', () => {
  const dir = tempDir();
  const outside = tempDir();
  make(outside, ['[ABC-123].mp4']);
  const files = ['.fctl-old-1-2-0/[ABC-123].mp4', '$RECYCLE.BIN/[ABC-123].mp4'];
  make(dir, files);
  fs.symlinkSync(outside, path.join(dir, '[ABC-123]'), 'junction');
  const result = normalizeFiles(dir);
  assert.deepStrictEqual(tree(dir).filter((name) => !name.startsWith('[ABC-123]')), [...files].sort());
  assert.strictEqual(result.skipped.length, 3);
  assert.deepStrictEqual(fs.readdirSync(outside), ['[ABC-123].mp4']);
});

test('번호가 여럿인 이름은 보고하고, 바꿀 것이 없는 숨김 파일은 보고하지 않는다', () => {
  const dir = tempDir();
  make(dir, ['ABC-123 XYZ-999.mp4', '.hidden', 'desktop.ini']);
  const result = normalizeFiles(dir);
  assert.strictEqual(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /Several numbers/);
  assert.strictEqual(result.renamed.length, 0);
});

test('다시 실행해도 바뀌지 않는다', () => {
  const dir = tempDir();
  make(dir, ['영상 ABC-123.mp4']);
  normalizeFiles(dir);
  const again = normalizeFiles(dir);
  assert.strictEqual(again.renamed.length, 0);
  assert.deepStrictEqual(tree(dir), ['ABC-123 영상.mp4']);
});

test('미리보기는 아무것도 바꾸지 않고 같은 계획을 보여 준다', () => {
  const dir = tempDir();
  make(dir, ['영상 ABC-123.mp4']);
  const result = normalizeFiles(dir, { dryRun: true });
  assert.deepStrictEqual(tree(dir), ['영상 ABC-123.mp4']);
  assert.match(formatNormalize(result), /\[Preview\] Rename: 영상 ABC-123\.mp4 -> ABC-123 영상\.mp4/);
});

test('보호 경로는 거부한다', () => {
  assert.throws(() => normalizeFiles(process.env.SystemRoot ?? 'C:\\Windows'), FcError);
});

test('normalize 명령은 결과를 보여 주고 실패가 있으면 오류로 끝낸다', (t) => {
  const dir = tempDir();
  make(dir, ['[ABC-123].mp4', 'abc-456.mp4']);
  assert.match(run(['normalize', dir, '--dry-run']), /\[Preview\] Rename 1, lowercase words 1/);
  // It makes the original name undeletable like a locked file. It deletes the new name it made and rolls back.
  const unlinkSync = fs.unlinkSync;
  const mock = t.mock.method(fs, 'unlinkSync', (p) => {
    if (path.basename(p) === '[ABC-123].mp4') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return unlinkSync(p);
  });
  assert.throws(() => run(['normalize', dir]), (err) => err instanceof FcError && /^1 file could not be processed\./.test(err.message) && /Failed: .*EBUSY/.test(err.output));
  assert.deepStrictEqual(tree(dir), ['[ABC-123].mp4', 'abc-456.mp4']);
  mock.mock.restore();
  assert.match(run(['normalize', dir, '--include-lowercase']), /Rename 2, lowercase words 0, conflicts 0, skipped 0, failed 0/);
  assert.deepStrictEqual(tree(dir), ['ABC-123.mp4', 'ABC-456.mp4']);
});

test('normalize 명령은 잘못된 인자를 거부한다', () => {
  const dir = tempDir();
  assert.throws(() => run(['normalize']), /Usage/);
  assert.throws(() => run(['normalize', dir, 'more']), /Only one target/);
  assert.throws(() => run(['normalize', 'C:']), /drive letter/);
  assert.throws(() => run(['normalize', dir, '--force']), /--force/);
  assert.throws(() => run(['normalize', dir, '--permanent']), /--permanent/);
  assert.throws(() => run(['normalize', dir, '--remove-archives']), /used only with extract-all/);
  assert.throws(() => run(['flatten', dir, '--include-lowercase']), /used only with normalize/);
});

test('normalize는 이전 실행이 남긴 같은 파일의 다른 이름을 겹침 사유에 알린다 (1차 리뷰, #73)', () => {
  const dir = tempDir();
  make(dir, ['[ABC-123].mp4']);
  fs.linkSync(path.join(dir, '[ABC-123].mp4'), path.join(dir, 'ABC-123.mp4'));
  const result = normalizeFiles(dir);
  assert.deepStrictEqual(result.renamed, []);
  assert.match(result.conflicts[0].reason, /The name already exists\. \(another name of the same file/);
});

test('받는 중인 파일과 그 표시 파일이 옆에 있는 파일은 바꾸지 않고 알린다 (#94)', () => {
  const dir = tempDir();
  make(dir, [
    '영상 ABC-123.mp4.crdownload',
    '영상 BCD-234.mp4.part',
    '영상 CDE-345.mp4',
    '영상 CDE-345.mp4.aria2',
    'x.mp4.download/영상 DEF-456.mp4',
    '받음 EFG-567.mp4',
  ]);
  const result = normalizeFiles(dir);
  assert.deepStrictEqual(tree(dir), ['EFG-567 받음.mp4', 'x.mp4.download/DEF-456 영상.mp4', '영상 ABC-123.mp4.crdownload', '영상 BCD-234.mp4.part', '영상 CDE-345.mp4', '영상 CDE-345.mp4.aria2'].sort());
  const reasons = Object.fromEntries(result.skipped.map((item) => [path.relative(dir, item.path).replaceAll(path.sep, '/'), item.reason]));
  assert.match(reasons['영상 ABC-123.mp4.crdownload'], /name of a file being downloaded \(\.crdownload\)/);
  assert.match(reasons['영상 BCD-234.mp4.part'], /name of a file being downloaded/);
  assert.match(reasons['영상 CDE-345.mp4'], /marker file \(영상 CDE-345\.mp4\.aria2\)/);
  assert.match(reasons['영상 CDE-345.mp4.aria2'], /name of a file being downloaded/);
  // Even inside a Safari marker folder, if the folder name (x.mp4.download) and the file name differ, it is not seen as a marker. Only the x.mp4 inside is downloading.
  assert.strictEqual(result.renamed.length, 2);
});

test('Safari 표시 폴더 안에서 받는 중인 파일은 바꾸지 않는다 (#94)', () => {
  const dir = tempDir();
  make(dir, ['영상 ABC-123.mp4.download/영상 ABC-123.mp4']);
  const result = normalizeFiles(dir);
  assert.deepStrictEqual(tree(dir), ['영상 ABC-123.mp4.download/영상 ABC-123.mp4']);
  assert.match(result.skipped[0].reason, /marker folder \(영상 ABC-123\.mp4\.download\)/);
});

test('~로 시작하는 임시 파일은 알리지 않고 그대로 둔다 (#94)', () => {
  const dir = tempDir();
  make(dir, ['~abc-123.mp4', '~BCD-234 영상.mp4', '~$문서 ABC-123.docx']);
  const result = normalizeFiles(dir, { includeLowercase: true });
  assert.deepStrictEqual(tree(dir), ['~$문서 ABC-123.docx', '~BCD-234 영상.mp4', '~abc-123.mp4'].sort());
  assert.strictEqual(result.renamed.length + result.skipped.length + result.inferred.length, 0);
});

test('프로그램·프로젝트·실행 파일 폴더 안의 파일은 바꾸지 않고 폴더마다 한 번 알린다 (#94)', () => {
  const dir = tempDir();
  make(dir, [
    'node_modules/pkg/README ABC-123.md',
    'node_modules/pkg/lib/foo-12.js',
    'proj/package.json',
    'proj/src/python-39.js',
    'App/setup ABC-123.exe',
    'App/core.dll',
    'App/sub/note BCD-234.txt',
    'tools/run CDE-345.exe',
    '그냥 DEF-456.txt',
  ]);
  const result = normalizeFiles(dir, { includeLowercase: true });
  assert.deepStrictEqual(tree(dir), [
    'App/core.dll',
    'App/setup ABC-123.exe',
    'App/sub/note BCD-234.txt',
    'tools/CDE-345 run.exe',
    'DEF-456 그냥.txt',
    'node_modules/pkg/README ABC-123.md',
    'node_modules/pkg/lib/foo-12.js',
    'proj/package.json',
    'proj/src/python-39.js',
  ].sort());
  const skipped = result.skipped.map((item) => [path.relative(dir, item.path), item.reason]).sort();
  assert.deepStrictEqual(skipped.map(([relative]) => relative), ['App', 'node_modules', 'proj']);
  assert.match(skipped[0][1], /Names inside are not changed because the folder is a program folder holding both executables and DLLs/);
  assert.match(skipped[1][1], /program folder \(node_modules\)/);
  assert.match(skipped[2][1], /project folder \(contains package\.json\)/);
});

test('타겟이 프로그램 폴더 안이거나 프로젝트 폴더면 거부한다 (#94)', () => {
  const dir = tempDir();
  make(dir, ['node_modules/pkg/README ABC-123.md', 'proj/package.json', 'proj/영상 ABC-123.mp4']);
  assert.throws(() => normalizeFiles(path.join(dir, 'node_modules', 'pkg')), (err) => err instanceof FcError && /inside a program folder/.test(err.message));
  assert.throws(() => normalizeFiles(path.join(dir, 'proj')), (err) => err instanceof FcError && /looks like a project folder/.test(err.message));
  assert.deepStrictEqual(tree(dir), ['node_modules/pkg/README ABC-123.md', 'proj/package.json', 'proj/영상 ABC-123.mp4']);
});

test('타겟의 위 폴더가 프로젝트·프로그램 폴더면 아무것도 바꾸지 않고 거부한다 (#167)', () => {
  const project = tempDir();
  make(project, ['myproj/package.json', 'myproj/src/영상 ABC-123.mp4', 'myproj/src/a/b/그림 BCD-234.png']);
  assert.throws(() => normalizeFiles(path.join(project, 'myproj', 'src')), (err) => err instanceof FcError && /a parent folder looks like a project folder \(contains package\.json\): .*myproj$/.test(err.message));
  // It blocks at any number of levels up, and also refuses when only making the plan (planNormalize).
  assert.throws(() => planNormalize(path.join(project, 'myproj', 'src', 'a', 'b')), (err) => err instanceof FcError && /a parent folder looks like a project folder/.test(err.message));
  assert.deepStrictEqual(tree(project), ['myproj/package.json', 'myproj/src/a/b/그림 BCD-234.png', 'myproj/src/영상 ABC-123.mp4']);
  const program = tempDir();
  make(program, ['App/a.exe', 'App/b.dll', 'App/sub/영상 ABC-123.mp4']);
  assert.throws(() => normalizeFiles(path.join(program, 'App', 'sub')), (err) => err instanceof FcError && /a parent folder holds both executables and DLLs, so it is treated as a program folder: .*App$/.test(err.message));
  assert.deepStrictEqual(tree(program), ['App/a.exe', 'App/b.dll', 'App/sub/영상 ABC-123.mp4']);
  // A marker file in a neighboring folder is not a folder above, so it is not blocked.
  const side = tempDir();
  make(side, ['lib/package.json', 'videos/영상 ABC-123.mp4']);
  normalizeFiles(path.join(side, 'videos'));
  assert.deepStrictEqual(tree(side), ['lib/package.json', 'videos/ABC-123 영상.mp4']);
});

test('저장한 웹 페이지와 그 _files 폴더는 바꾸지 않는다 (#94)', () => {
  const dir = tempDir();
  make(dir, ['페이지 ABC-123.html', '페이지 ABC-123_files/그림 BCD-234.png', '다른 CDE-345.html']);
  const result = normalizeFiles(dir);
  assert.deepStrictEqual(tree(dir), ['CDE-345 다른.html', '페이지 ABC-123.html', '페이지 ABC-123_files/그림 BCD-234.png'].sort());
  const reasons = result.skipped.map((item) => `${path.relative(dir, item.path)}: ${item.reason}`).sort();
  assert.strictEqual(reasons.length, 2);
  assert.match(reasons[0], /^페이지 ABC-123\.html: Not renamed because it is a web page linked by name to the resource folder \(페이지 ABC-123_files\)/);
  assert.match(reasons[1], /^페이지 ABC-123_files: Names inside are not changed because the folder is a resource folder of the web page \(페이지 ABC-123\.html\)/);
});

test('숨김 속성 폴더 안의 파일은 바꾸지 않는다 (#94)', { skip: process.platform !== 'win32' }, () => {
  const { execFileSync } = require('node:child_process');
  const dir = tempDir();
  make(dir, ['숨김/영상 ABC-123.mp4', '보임/영상 BCD-234.mp4']);
  execFileSync('attrib', ['+h', path.join(dir, '숨김')]);
  const result = normalizeFiles(dir);
  assert.deepStrictEqual(tree(dir), ['보임/BCD-234 영상.mp4', '숨김/영상 ABC-123.mp4']);
  assert.match(result.skipped[0].reason, /folder with the hidden attribute/);
});

test('웹 페이지와 _files 폴더는 대소문자가 달라도 짝으로 보고, .htm도 같다 (1차 리뷰, #94)', () => {
  const dir = tempDir();
  make(dir, ['Page ABC-123.HTML', 'page ABC-123_files/a.png', '옛 BCD-234.htm', '옛 BCD-234_files/b.png']);
  const result = normalizeFiles(dir);
  assert.deepStrictEqual(tree(dir), ['Page ABC-123.HTML', 'page ABC-123_files/a.png', '옛 BCD-234.htm', '옛 BCD-234_files/b.png'].sort());
  const reasons = result.skipped.map((item) => `${path.basename(item.path)}: ${item.reason}`).sort();
  assert.deepStrictEqual(reasons, [
    'Page ABC-123.HTML: Not renamed because it is a web page linked by name to the resource folder (page ABC-123_files).',
    '옛 BCD-234.htm: Not renamed because it is a web page linked by name to the resource folder (옛 BCD-234_files).',
  ]);
});

test('바뀔 파일이 없으면 숨김 속성을 확인하려고 PowerShell을 부르지 않는다 (1차 리뷰, #94)', (t) => {
  const commands = require('../src/commands');
  const dir = tempDir();
  make(dir, ['ABC-123 영상.mp4', 'sub/그냥.txt']);
  const hidden = t.mock.method(commands, 'hiddenOrSystemEntries');
  assert.strictEqual(normalizeFiles(dir).renamed.length, 0);
  assert.strictEqual(hidden.mock.callCount(), 0);
  make(dir, ['sub/영상 BCD-234.mp4']);
  assert.strictEqual(normalizeFiles(dir).renamed.length, 1);
  assert.strictEqual(hidden.mock.callCount(), 1);
});

test('숨김 속성 폴더 안의 보고할 파일은 다른 파일의 순서와 관계없이 폴더로만 알린다 (2차 리뷰, #94)', { skip: process.platform !== 'win32' }, () => {
  const { execFileSync } = require('node:child_process');
  for (const other of ['a/영상 CDE-345.mp4', 'z/영상 CDE-345.mp4', null]) {
    const dir = tempDir();
    make(dir, ['h/영상 ABC-123 BCD-234.mp4', ...(other ? [other] : [])]);
    execFileSync('attrib', ['+h', path.join(dir, 'h')]);
    const result = normalizeFiles(dir, { dryRun: true });
    assert.deepStrictEqual(result.skipped.map((item) => path.relative(dir, item.path)), [], String(other));
  }
});
