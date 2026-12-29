'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FcError } = require('../src/commands');
const { planProductNames, applyProductNames, addProductNumbers, formatProductNumbers } = require('../src/productName');
const { deviceNamePattern } = require('../src/target');
const { run } = require('../bin/fctl');

// The temporary folder is under the AppData of the real user folder and is refused as a protected path, so the user folder is swapped with a fake path.
test.mock.method(os, 'homedir', () => path.join(path.parse(os.tmpdir()).root, 'fc-no-such-home'));

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-name-'));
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

function tree(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/'))
    .sort();
}

const u32 = (value) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value);
  return b;
};

function box(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]);
}

// A minimal MP4 that holds only a title and a comment
function mp4({ title, comment }) {
  const item = (type, text) => box(type, box('data', u32(1), u32(0), Buffer.from(text, 'utf8')));
  const items = [title !== undefined && item('©nam', title), comment !== undefined && item('©cmt', comment)].filter(Boolean);
  return Buffer.concat([box('ftyp', Buffer.from('isom')), box('moov', box('udta', box('meta', u32(0), box('ilst', ...items))))]);
}

test('폴더명의 번호를 파일명 앞에 넣는다', () => {
  const dir = tempDir();
  make(dir, ['ABC-123 제목/video.mp4', 'ABC-123 제목/CD2.MKV']);
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), ['ABC-123 제목/ABC-123 CD2.MKV', 'ABC-123 제목/ABC-123 video.mp4']);
  assert.strictEqual(result.renamed.length, 2);
  assert.strictEqual(result.renamed[0].source, 'folder');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123 제목', 'ABC-123 video.mp4'), 'utf8'), 'ABC-123 제목/video.mp4');
});

test('메타데이터 제목과 코멘트의 번호를 넣는다', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.mp4'), mp4({ title: 'ABC-123 제목' }));
  fs.writeFileSync(path.join(dir, 'b.mov'), mp4({ comment: 'XYZ-999 메모' }));
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), ['ABC-123 a.mp4', 'XYZ-999 b.mov']);
  assert.deepStrictEqual(result.renamed.map((item) => item.source), ['title', 'comment']);
});

test('제목의 다른 글자는 이름에 넣지 않는다', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.mp4'), mp4({ title: '..\\..\\evil\r\n\u202EABC-123 gpj.exe' }));
  addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), ['ABC-123 a.mp4']);
});

test('파일명에 대문자 번호가 있으면 건너뛰고 메타데이터를 읽지 않으며, 보고에 번호를 적는다', (t) => {
  const dir = tempDir();
  make(dir, ['ABC-123.mp4', 'XYZ-999/ABC-789 제목.mp4']);
  const readSync = t.mock.method(fs, 'readSync');
  const result = addProductNumbers(dir);
  assert.strictEqual(readSync.mock.callCount(), 0);
  assert.deepStrictEqual(tree(dir), ['ABC-123.mp4', 'XYZ-999/ABC-789 제목.mp4']);
  assert.deepStrictEqual(result.already.map((item) => item.number).sort(), ['ABC-123', 'ABC-789']);
  assert.strictEqual(result.renamed.length, 0);
  assert.match(formatProductNumbers(result), /Already present: ABC-123\.mp4 \(ABC-123\)/);
});

test('파일명의 소문자 번호는 다른 곳에 번호가 없거나 같으면 건너뛰고, 다르면 엇갈림으로 보고한다', () => {
  const dir = tempDir();
  make(dir, ['영상 abc-456.mkv', 'ABC-123/abc-123 x.mp4', 'ABC-123/intro-01.mp4', 'ABC-123/summer-2023.mkv']);
  fs.writeFileSync(path.join(dir, 'trip-2023.mp4'), mp4({ title: 'XYZ-999 t' }));
  const result = addProductNumbers(dir);
  assert.strictEqual(result.renamed.length, 0);
  assert.deepStrictEqual(result.already.map((item) => item.number).sort(), ['ABC-123', 'ABC-456']);
  assert.deepStrictEqual(result.conflicts.map((item) => item.numbers).sort(), [
    ['INTRO-01', 'ABC-123'],
    ['SUMMER-2023', 'ABC-123'],
    ['TRIP-2023', 'XYZ-999'],
  ]);
});

test('파일명에 글자가 붙은 번호가 있으면 같은 번호를 또 넣지 않는다', () => {
  const dir = tempDir();
  const files = ['ABC-123-01.mp4', 'abc-123-02.mp4', 'ABC-123A.mp4', 'ABC-123CD1.mkv', '1ABC-123.mp4', 'Abc-123.mp4'].map((name) => `ABC-123/${name}`);
  make(dir, files);
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), [...files].sort());
  assert.strictEqual(result.already.length, files.length);
});

test('전각으로 쓴 같은 번호도 이미 있는 것으로 본다', () => {
  const dir = tempDir();
  const files = ['ABC-123/ａｂｃ－１２３.mp4', 'ABC-123/ＡＢＣ－１２３-01.mp4'];
  make(dir, files);
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), [...files].sort());
  assert.deepStrictEqual(result.already.map((item) => item.number), ['ABC-123', 'ABC-123']);
  assert.strictEqual(result.conflicts.length, 0);
});

test('엇갈린 번호 목록은 파일명의 말을 함께 적고 중복을 뺀다', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'abc-123.mp4'), mp4({ title: 'ABC-123 XYZ-999' }));
  fs.writeFileSync(path.join(dir, 'trip-2023.mp4'), mp4({ comment: 'AAA-111 BBB-222' }));
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(result.conflicts.map((item) => item.numbers), [
    ['ABC-123', 'XYZ-999'],
    ['TRIP-2023', 'AAA-111', 'BBB-222'],
  ]);
});

test('번호의 일부만 겹치는 이름에는 번호를 넣고, 글자가 붙은 다른 번호는 엇갈림으로 보고한다', () => {
  const dir = tempDir();
  make(dir, ['ABC-123/ABC-1234x.mp4', 'ABC-123/QWERTYABC-123.mp4']);
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), ['ABC-123/ABC-123 QWERTYABC-123.mp4', 'ABC-123/ABC-1234x.mp4']);
  // ABC-1234x is seen as another number with letters attached, ABC-1234 (#75).
  assert.deepStrictEqual(result.conflicts.map((item) => item.numbers), [['ABC-1234', 'ABC-123']]);
});

test('.ts와 .mts는 전송 스트림일 때만 영상으로 본다', () => {
  const dir = tempDir();
  make(dir, ['PROJ-123/src/index.ts', 'PROJ-123/src/mod.mts', 'PROJ-123/short.ts']);
  const firstOnly = Buffer.alloc(600);
  firstOnly[0] = 0x47;
  fs.writeFileSync(path.join(dir, 'PROJ-123', 'first.ts'), firstOnly);
  const packets = (start, step) => {
    const data = Buffer.alloc(start + step * 3);
    for (let i = start; i < data.length; i += step) data[i] = 0x47;
    return data;
  };
  fs.writeFileSync(path.join(dir, 'PROJ-123', 'a.ts'), packets(0, 188));
  fs.writeFileSync(path.join(dir, 'PROJ-123', 'b.mts'), packets(4, 192));
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), ['PROJ-123/PROJ-123 a.ts', 'PROJ-123/PROJ-123 b.mts', 'PROJ-123/first.ts', 'PROJ-123/short.ts', 'PROJ-123/src/index.ts', 'PROJ-123/src/mod.mts']);
  assert.strictEqual(result.notFound.length + result.skipped.length, 0);
});

test('영상이 아닌 .ts는 건너뛰는 자리에 있어도 보고하지 않고, 전송 스트림이면 보고한다', () => {
  const dir = tempDir();
  make(dir, ['PROJ-123/.eslintrc.ts', 'PROJ-123/.env.mts', '.git/x.ts', '.fctl-old-1-2-3/b.ts']);
  const quiet = addProductNumbers(dir);
  assert.strictEqual(quiet.skipped.length, 0);
  const video = Buffer.alloc(188 * 3);
  for (let i = 0; i < video.length; i += 188) video[i] = 0x47;
  fs.writeFileSync(path.join(dir, 'PROJ-123', '.v.ts'), video);
  const result = addProductNumbers(dir);
  assert.strictEqual(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /starts with a dot/);
});

test('파일을 확인하다 난 시스템 오류는 그 파일만 건너뛴다', (t) => {
  const dir = tempDir();
  make(dir, ['ABC-123/a.mp4', 'ABC-123/b.mp4']);
  const lstatSync = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (p, options) => {
    if (String(p).endsWith('ABC-123 a.mp4')) throw Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'lstat' });
    return lstatSync(p, options);
  });
  const plan = planProductNames(dir);
  t.mock.restoreAll();
  assert.match(plan.skipped[0].reason, /EPERM/);
  assert.strictEqual(plan.renames.length, 1);
});

test('계획 뒤에 원본이나 부모가 바뀌면 그 파일만 실패하고 타겟 밖을 바꾸지 않는다', () => {
  const dir = tempDir();
  const outside = tempDir();
  make(outside, ['a.mp4']);
  make(dir, ['ABC-123/link.mp4', 'ABC-123/folder.mp4', 'ABC-123/ok.mp4', 'XYZ-999/p.mp4']);
  const plan = planProductNames(dir);
  fs.rmSync(path.join(dir, 'ABC-123', 'link.mp4'));
  fs.symlinkSync(outside, path.join(dir, 'ABC-123', 'link.mp4'), 'junction');
  fs.rmSync(path.join(dir, 'ABC-123', 'folder.mp4'));
  fs.mkdirSync(path.join(dir, 'ABC-123', 'folder.mp4'));
  fs.rmSync(path.join(dir, 'XYZ-999'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'XYZ-999'), 'junction');
  fs.writeFileSync(path.join(outside, 'p.mp4'), 'o');
  const result = applyProductNames(plan);
  assert.deepStrictEqual(result.renamed.map((item) => item.name), ['ABC-123 ok.mp4']);
  assert.strictEqual(result.failed.length, 3);
  assert.deepStrictEqual(fs.readdirSync(outside).sort(), ['a.mp4', 'p.mp4']);
});

test('실행 때 대상이 끊어진 정션이면 원본을 남기고 타겟 밖에 만들지 않는다', () => {
  const dir = tempDir();
  const outside = tempDir();
  make(dir, ['ABC-123/a.mp4']);
  const plan = planProductNames(dir);
  const gone = path.join(outside, 'gone');
  fs.mkdirSync(gone);
  fs.symlinkSync(gone, path.join(dir, 'ABC-123', 'ABC-123 a.mp4'), 'junction');
  fs.rmdirSync(gone);
  const result = applyProductNames(plan);
  assert.strictEqual(result.failed.length, 1);
  assert.match(result.failed[0].reason, /the name already exists/);
  assert.ok(fs.existsSync(path.join(dir, 'ABC-123', 'a.mp4')));
  assert.deepStrictEqual(fs.readdirSync(outside), []);
});

test('계획 뒤에 부모가 타겟 안의 정션으로 바뀌면 다른 파일을 바꾸지 않는다', () => {
  const dir = tempDir();
  make(dir, ['ABC-123/a.mp4']);
  const plan = planProductNames(dir);
  fs.rmSync(path.join(dir, 'ABC-123'), { recursive: true });
  make(dir, ['other/a.mp4']);
  fs.symlinkSync(path.join(dir, 'other'), path.join(dir, 'ABC-123'), 'junction');
  const result = applyProductNames(plan);
  assert.match(result.failed[0].reason, /The path changed after planning/);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'other')), ['a.mp4']);
});

test('이름 변경이 실패했을 때 자리표시에 다른 내용이 생겼으면 지우지 않는다', (t) => {
  const dir = tempDir();
  make(dir, ['ABC-123/a.mp4']);
  // On a drive that cannot make hard links (FAT32, exFAT, and so on), it moves with the method that first creates an empty placeholder.
  t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('not supported'), { code: 'EPERM' });
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    fs.writeFileSync(to, '새 내용');
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  const result = addProductNumbers(dir);
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /not deleted/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123', 'ABC-123 a.mp4'), 'utf8'), '새 내용');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123', 'a.mp4'), 'utf8'), 'ABC-123/a.mp4');
});

test('두 번 실행해도 번호를 또 넣지 않는다', () => {
  const dir = tempDir();
  make(dir, ['ABC-123/video.mp4']);
  addProductNumbers(dir);
  const again = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), ['ABC-123/ABC-123 video.mp4']);
  assert.strictEqual(again.renamed.length, 0);
  assert.strictEqual(again.already.length, 1);
});

test('못 찾은 파일을 목록으로 보고하고 건드리지 않는다', () => {
  const dir = tempDir();
  make(dir, ['video.flv', '새 폴더/x.avi', 'summer-2023/y.wmv']);
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), ['summer-2023/y.wmv', 'video.flv', '새 폴더/x.avi']);
  assert.strictEqual(result.notFound.length, 3);
  assert.strictEqual(result.notFound[0].note, null);
});

test('깨진 MP4는 사유와 함께 못 찾음으로 보고하고, 폴더명에 번호가 있으면 쓴다', () => {
  const dir = tempDir();
  make(dir, ['bad.mp4', 'ABC-123/bad2.mp4']);
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), ['ABC-123/ABC-123 bad2.mp4', 'bad.mp4']);
  assert.match(result.notFound[0].note, /Not an MP4\/MOV format/);
});

test('메타데이터를 읽지 않는 형식은 내용을 보지 않는다', (t) => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.avi'), mp4({ title: 'ABC-123' }));
  const readSync = t.mock.method(fs, 'readSync');
  const result = addProductNumbers(dir);
  assert.strictEqual(readSync.mock.callCount(), 0);
  assert.strictEqual(result.notFound[0].note, null);
});

test('영상이 아닌 파일은 다루지도 보고하지도 않는다', () => {
  const dir = tempDir();
  make(dir, ['ABC-123/메모.txt', 'ABC-123/자막.srt', 'noext']);
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), ['ABC-123/메모.txt', 'ABC-123/자막.srt', 'noext']);
  assert.match(formatProductNumbers(result), /Rename 0, already present 0, not found 0/);
});

test('번호가 엇갈리면 바꾸지 않고 보고한다', () => {
  const dir = tempDir();
  make(dir, ['XYZ-999/ABC-123/video.mp4', 'AAA-111 BBB-222/x.mkv']);
  fs.mkdirSync(path.join(dir, 'CCC-333'));
  fs.writeFileSync(path.join(dir, 'CCC-333', 't.mp4'), mp4({ title: 'DDD-444' }));
  const result = addProductNumbers(dir);
  assert.strictEqual(result.renamed.length, 0);
  assert.deepStrictEqual(result.conflicts.map((item) => item.numbers).sort(), [
    ['AAA-111', 'BBB-222'],
    ['ABC-123', 'XYZ-999'],
    ['DDD-444', 'CCC-333'],
  ]);
  assert.ok(fs.existsSync(path.join(dir, 'CCC-333', 't.mp4')));
});

test('코멘트의 다른 번호는 제목이나 폴더의 번호를 막지 않지만, 코멘트끼리 엇갈리면 고르지 않는다', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.mp4'), mp4({ title: 'ABC-123', comment: 'XYZ-999' }));
  fs.writeFileSync(path.join(dir, 'b.mp4'), mp4({ comment: 'AAA-111 BBB-222' }));
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), ['ABC-123 a.mp4', 'b.mp4']);
  assert.deepStrictEqual(result.conflicts[0].numbers, ['AAA-111', 'BBB-222']);
});

test('타겟 자신의 폴더 이름은 쓰지 않는다', () => {
  const parent = tempDir();
  make(parent, ['ABC-123/video.mp4']);
  const result = addProductNumbers(path.join(parent, 'ABC-123'));
  assert.strictEqual(result.notFound.length, 1);
  assert.deepStrictEqual(tree(parent), ['ABC-123/video.mp4']);
});

test('같은 이름이 있으면 덮어쓰지 않고 건너뛴다', () => {
  const dir = tempDir();
  make(dir, ['ABC-123/video.mp4', 'ABC-123/ABC-123 video.mp4']);
  fs.mkdirSync(path.join(dir, 'XYZ-999', 'XYZ-999 v.mp4'), { recursive: true });
  make(dir, ['XYZ-999/v.mp4']);
  const result = addProductNumbers(dir);
  assert.strictEqual(result.renamed.length, 0);
  assert.strictEqual(result.skipped.length, 2);
  assert.match(result.skipped[0].reason, /the name already exists/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123', 'ABC-123 video.mp4'), 'utf8'), 'ABC-123/ABC-123 video.mp4');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123', 'video.mp4'), 'utf8'), 'ABC-123/video.mp4');
});

test('계획 뒤에 이름이 차면 덮어쓰지 않고 실패로 보고한다', (t) => {
  const dir = tempDir();
  make(dir, ['ABC-123/a.mp4', 'ABC-123/b.mp4']);
  // Right before the non-overwriting move (hard link, #73), another program creates the same name.
  const linkSync = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (String(to).endsWith('ABC-123 a.mp4')) fs.writeFileSync(to, '새 내용');
    return linkSync(from, to);
  });
  const result = addProductNumbers(dir);
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /the name already exists/);
  assert.strictEqual(result.renamed.length, 1);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123', 'ABC-123 a.mp4'), 'utf8'), '새 내용');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ABC-123', 'a.mp4'), 'utf8'), 'ABC-123/a.mp4');
});

// It makes the original name undeletable like a locked file. Even a locked file gets a hard link, and only deleting the original name fails with EBUSY.
function lockSource(t, locked) {
  const unlinkSync = fs.unlinkSync;
  return t.mock.method(fs, 'unlinkSync', (p) => {
    if (p === locked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return unlinkSync(p);
  });
}

test('이름 변경이 실패하면 만든 새 이름을 지우고 나머지를 계속한다', (t) => {
  const dir = tempDir();
  make(dir, ['ABC-123/a.mp4', 'ABC-123/b.mp4']);
  lockSource(t, path.join(dir, 'ABC-123', 'a.mp4'));
  const result = addProductNumbers(dir);
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /EBUSY/);
  assert.deepStrictEqual(tree(dir), ['ABC-123/ABC-123 b.mp4', 'ABC-123/a.mp4']);
});

test('이름이 너무 길어지면 건너뛴다', () => {
  const dir = tempDir();
  const long = `${'가'.repeat(248)}.mp4`;
  make(dir, [`ABC-123/${long}`]);
  const result = addProductNumbers(dir);
  assert.match(result.skipped[0].reason, /name is too long/);
  assert.deepStrictEqual(tree(dir), [`ABC-123/${long}`]);
});

test('잔여물, 시스템 폴더, 저장소 안의 파일, 점 파일은 건드리지 않고 보고한다', () => {
  const dir = tempDir();
  const files = ['.fctl-old-1-2-0/ABC-123/a.mp4', '$RECYCLE.BIN/ABC-123/b.mp4', '.git/ABC-123/c.mp4', 'ABC-123/.d.mp4'];
  make(dir, files);
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(tree(dir), [...files].sort());
  assert.strictEqual(result.skipped.length, 4);
  assert.strictEqual(result.renamed.length, 0);
});

test('링크는 바꾸지 않고, 타겟 밖을 가리키는 정션 안으로 들어가지 않는다', () => {
  const dir = tempDir();
  const outside = tempDir();
  make(outside, ['ABC-123/a.mp4']);
  fs.symlinkSync(path.join(outside, 'ABC-123'), path.join(dir, 'XYZ-999.mp4'), 'junction');
  fs.symlinkSync(path.join(outside, 'ABC-123'), path.join(dir, 'ABC-123'), 'junction');
  const result = addProductNumbers(dir);
  assert.strictEqual(result.skipped.length, 2);
  assert.match(result.skipped[0].reason, /Links/);
  assert.match(result.skipped[1].reason, /Links/);
  assert.deepStrictEqual(tree(outside), ['ABC-123/a.mp4']);
});

test('해석이 갈리는 이름은 건너뛴다', () => {
  const dir = tempDir();
  make(dir, ['ABC-123/x.mp4']);
  const device = path.join(dir, 'ABC-123', 'Con.mp4');
  fs.renameSync(path.join(dir, 'ABC-123', 'x.mp4'), `\\\\?\\${device}`);
  test.after(() => fs.rmSync(`\\\\?\\${device}`, { force: true }));
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(result.skipped.map((item) => item.path), [device]);
  assert.match(result.skipped[0].reason, /interpreted differently on Windows/);
  assert.strictEqual(result.renamed.length, 0);
});

test('Windows 11 24H2 이상에서는 장치 이름으로 시작하지만 점이 둘 이상인 이름에 번호를 넣는다 (#53)', { skip: process.platform !== 'win32' }, () => {
  const dir = tempDir();
  make(dir, ['ABC-123/Con.Air.1997.mp4']);
  const result = addProductNumbers(dir);
  if (deviceNamePattern() === deviceNamePattern('10.0.26200')) {
    assert.deepStrictEqual(result.renamed.map((item) => item.name), ['ABC-123 Con.Air.1997.mp4']);
    assert.deepStrictEqual(tree(dir), ['ABC-123/ABC-123 Con.Air.1997.mp4']);
  } else {
    assert.strictEqual(result.skipped.length, 1);
  }
});

test('미리보기는 아무것도 바꾸지 않고 같은 계획을 보여 준다', () => {
  const dir = tempDir();
  make(dir, ['ABC-123/video.mp4']);
  const result = addProductNumbers(dir, { dryRun: true });
  assert.deepStrictEqual(tree(dir), ['ABC-123/video.mp4']);
  assert.strictEqual(result.renamed[0].name, 'ABC-123 video.mp4');
  assert.match(formatProductNumbers(result), /\[Preview\] Rename: ABC-123[\\/]video\.mp4 -> ABC-123 video\.mp4 \(folder name, could not read metadata: Not an MP4\/MOV format/);
  assert.strictEqual(fs.lstatSync(path.join(dir, 'ABC-123')).isDirectory(), true);
});

test('planProductNames는 파일을 바꾸지 않는다', () => {
  const dir = tempDir();
  make(dir, ['ABC-123/video.mp4']);
  const plan = planProductNames(dir);
  assert.strictEqual(plan.renames[0].to, path.join(dir, 'ABC-123', 'ABC-123 video.mp4'));
  assert.deepStrictEqual(tree(dir), ['ABC-123/video.mp4']);
});

test('보호 경로는 거부한다', () => {
  assert.throws(() => addProductNumbers(process.env.SystemRoot ?? 'C:\\Windows'), FcError);
});

test('product-number 명령은 결과를 보여 주고 실패가 있으면 오류로 끝낸다', (t) => {
  const dir = tempDir();
  make(dir, ['ABC-123/a.mp4', 'b.avi']);
  assert.match(run(['product-number', dir, '--dry-run']), /\[Preview\] Rename 1, already present 0, not found 1/);
  assert.deepStrictEqual(tree(dir), ['ABC-123/a.mp4', 'b.avi']);
  const locked = lockSource(t, path.join(dir, 'ABC-123', 'a.mp4'));
  assert.throws(() => run(['product-number', dir]), (err) => err instanceof FcError && /^1 file could not be processed\./.test(err.message) && /Failed: .*EBUSY/.test(err.output));
  locked.mock.restore();
  assert.match(run(['product-number', dir]), /Not found: b\.avi\nRename 1/);
  assert.deepStrictEqual(tree(dir), ['ABC-123/ABC-123 a.mp4', 'b.avi']);
});

test('product-number 명령은 잘못된 인자를 거부한다', () => {
  const dir = tempDir();
  assert.throws(() => run(['product-number']), /Usage/);
  assert.throws(() => run(['product-number', dir, 'more']), /Only one target/);
  assert.throws(() => run(['product-number', 'C:']), /drive letter/);
  assert.throws(() => run(['product-number', dir, '--force']), /--force/);
  assert.throws(() => run(['product-number', dir, '--permanent']), /--permanent/);
});

test('product-number는 이전 실행이 중간에 멈춰 남긴 빈 파일과 같은 파일의 다른 이름을 사유를 구분해 알린다 (#73)', () => {
  const dir = tempDir();
  make(dir, ['ABC-123/a.mp4', 'ABC-123/b.mp4']);
  // A trace of stopping while moving by the old method (an empty placeholder)
  fs.writeFileSync(path.join(dir, 'ABC-123', 'ABC-123 a.mp4'), '');
  // A trace of stopping while moving by the current method (a hard link)
  fs.linkSync(path.join(dir, 'ABC-123', 'b.mp4'), path.join(dir, 'ABC-123', 'ABC-123 b.mp4'));
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(result.renamed, []);
  const reason = (name) => result.skipped.find((item) => path.basename(item.path) === name)?.reason;
  assert.match(reason('ABC-123 a.mp4'), /file is empty/);
  assert.match(reason('a.mp4'), /Not renamed because the name already exists: ABC-123 a\.mp4 \(that name is an empty file/);
  assert.match(reason('b.mp4'), /Not renamed because the name already exists: ABC-123 b\.mp4 \(another name of the same file/);
  // A name left by a hard link is a video with intact content, so it is counted as already having a number.
  assert.deepStrictEqual(result.already.map((item) => path.basename(item.path)), ['ABC-123 b.mp4']);
  assert.deepStrictEqual(tree(dir), ['ABC-123/ABC-123 a.mp4', 'ABC-123/ABC-123 b.mp4', 'ABC-123/a.mp4', 'ABC-123/b.mp4']);
});

// It makes one subfolder refuse reading (EPERM). It fails only readdirSync instead of a real ACL.
function denyFolder(t, denied) {
  const readdirSync = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (p, ...rest) => {
    if (p === denied) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    return readdirSync(p, ...rest);
  });
}

test('product-number는 읽을 수 없는 하위 폴더를 건너뜀으로 알리고 나머지 파일은 바꾼다 (#74)', (t) => {
  const dir = tempDir();
  make(dir, ['ABC-123/a.mp4', 'locked/XYZ-001/b.mp4', 'ok/DEF-456/c.mp4']);
  denyFolder(t, path.join(dir, 'locked'));
  const preview = addProductNumbers(dir, { dryRun: true });
  assert.deepStrictEqual(preview.renamed.map((item) => item.name).sort(), ['ABC-123 a.mp4', 'DEF-456 c.mp4']);
  assert.deepStrictEqual(preview.skipped, [{ path: path.join(dir, 'locked'), reason: 'Skipped the contents because the folder could not be read: EPERM' }]);
  assert.match(formatProductNumbers(preview), /Skipped: locked \(Skipped the contents because the folder could not be read: EPERM\)/);
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(result.failed, []);
  assert.strictEqual(result.skipped.length, 1);
  t.mock.restoreAll();
  assert.deepStrictEqual(tree(dir), ['ABC-123/ABC-123 a.mp4', 'locked/XYZ-001/b.mp4', 'ok/DEF-456/DEF-456 c.mp4']);
});

test('product-number는 타겟 자신을 읽을 수 없으면 아무것도 바꾸지 않고 실패한다 (#74)', (t) => {
  const dir = tempDir();
  make(dir, ['ABC-123/a.mp4']);
  denyFolder(t, dir);
  assert.throws(() => addProductNumbers(dir), /Cannot read the folder/);
  t.mock.restoreAll();
  assert.deepStrictEqual(tree(dir), ['ABC-123/a.mp4']);
});

test('fctl product-number는 읽을 수 없는 폴더만 건너뛰었으면 0으로 끝나고, 알 수 없는 읽기 오류는 전체를 실패시킨다 (1차 리뷰, #74)', (t) => {
  const dir = tempDir();
  make(dir, ['ABC-123/a.mp4', 'z-locked/b.mp4', 'b-locked/c.mp4']);
  const readdirSync = fs.readdirSync;
  let code = 'EPERM';
  t.mock.method(fs, 'readdirSync', (p, ...rest) => {
    if (path.basename(p).endsWith('-locked')) throw Object.assign(new Error('read failed'), { code });
    return readdirSync(p, ...rest);
  });
  // Several folders are reported in name order.
  assert.match(run(['product-number', dir, '--dry-run']), /Skipped: b-locked \(.*EPERM\)\n\[Preview\] Skipped: z-locked \(.*EPERM\)/);
  code = 'EIO';
  assert.throws(() => run(['product-number', dir]), (err) => err instanceof FcError && /Cannot read the folder: .*-locked \(EIO\)/.test(err.message));
  code = 'EPERM';
  assert.match(run(['product-number', dir]), /Rename 1, .*skipped 2, failed 0/);
  t.mock.restoreAll();
  assert.deepStrictEqual(tree(dir), ['ABC-123/ABC-123 a.mp4', 'b-locked/c.mp4', 'z-locked/b.mp4']);
});

test('제목이 영상 기술 용어(REMUX-2160 등)면 엇갈림으로 보지 않고 폴더 번호를 넣는다 (#89)', () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'ABC-123'));
  fs.writeFileSync(path.join(dir, 'ABC-123', 'x.mp4'), mp4({ title: 'REMUX-2160 BLURAY-1080 DTS-51' }));
  const result = addProductNumbers(dir);
  assert.strictEqual(result.conflicts.length, 0);
  assert.deepStrictEqual(tree(dir), ['ABC-123/ABC-123 x.mp4']);
});

test('containsNumber는 비ASCII 라틴 문자가 붙은 단어 중간을 같은 번호로 보지 않는다 (#92)', () => {
  const { containsNumber } = require('../src/video');
  assert.strictEqual(containsNumber('POKÉMON-12.mp4', 'MON-12'), false);
  assert.strictEqual(containsNumber('Pokémon-12.mp4', 'MON-12'), false);
  assert.strictEqual(containsNumber('영상mon-12.mp4', 'MON-12'), true);
  assert.strictEqual(containsNumber('[ABC-123] 제목.mp4', 'ABC-123'), true);
});

test('containsNumber는 가나 결합 부호 뒤의 번호를 같은 번호로 본다 (1차 리뷰, #92)', () => {
  const { containsNumber } = require('../src/video');
  assert.strictEqual(containsNumber('ガイドABC-123.mp4'.normalize('NFD'), 'ABC-123'), true);
});

test('글자가 붙은 다른 번호가 이름에 있으면 번호를 넣지 않고 엇갈림으로 보고한다 (#75)', () => {
  const dir = tempDir();
  make(dir, ['XYZ-999/ABC-123-01.mp4', 'XYZ-999/ABC-123A.mp4', 'XYZ-999/1ABC-123.mp4']);
  const result = addProductNumbers(dir);
  assert.strictEqual(result.renamed.length, 0);
  assert.deepStrictEqual(result.conflicts.map((item) => [path.basename(item.path), item.numbers]).sort(), [
    ['1ABC-123.mp4', ['ABC-123', 'XYZ-999']],
    ['ABC-123-01.mp4', ['ABC-123', 'XYZ-999']],
    ['ABC-123A.mp4', ['ABC-123', 'XYZ-999']],
  ]);
  assert.deepStrictEqual(tree(dir), ['XYZ-999/1ABC-123.mp4', 'XYZ-999/ABC-123-01.mp4', 'XYZ-999/ABC-123A.mp4']);
});

test('글자가 붙은 같은 번호와 하이픈 없이 적은 같은 번호는 이미 있음으로 둔다 (#75)', () => {
  const dir = tempDir();
  make(dir, ['ABC-123/ABC123.mp4', 'ABC-123/ABC_123 b.mp4', 'ABC-123/ABC 123 c.mp4', 'ABC-123/abc123 d.mp4', 'ABC-123/ABC-123-01.mp4', 'ABC-123/1ABC-123.mp4']);
  const result = addProductNumbers(dir);
  assert.strictEqual(result.renamed.length, 0);
  assert.strictEqual(result.conflicts.length, 0);
  assert.deepStrictEqual(result.already.map((item) => item.number), Array(6).fill('ABC-123'));
});

test('날짜 꼴, 제외 단어, 하이픈 없는 다른 번호, 단어 중간 말은 엇갈림이 아니라 번호를 넣는다 (#75)', () => {
  const dir = tempDir();
  make(dir, ['XYZ-999/ZZZ-2024-05-01.mp4', 'XYZ-999/PIC-2024-05-01.mp4', 'XYZ-999/ABC123.mp4', 'XYZ-999/H264 clip.mp4', 'XYZ-999/QWERTYABC-123.mp4', 'XYZ-999/ABC1234.mp4']);
  const result = addProductNumbers(dir);
  assert.strictEqual(result.conflicts.length, 0);
  assert.deepStrictEqual(tree(dir), [
    'XYZ-999/XYZ-999 ABC123.mp4',
    'XYZ-999/XYZ-999 ABC1234.mp4',
    'XYZ-999/XYZ-999 H264 clip.mp4',
    'XYZ-999/XYZ-999 PIC-2024-05-01.mp4',
    'XYZ-999/XYZ-999 QWERTYABC-123.mp4',
    'XYZ-999/XYZ-999 ZZZ-2024-05-01.mp4',
  ]);
});

test('앞에 라틴 문자가 붙은 하이픈 없는 말은 같은 번호로 보지 않고 번호를 넣는다 (1차 리뷰, #75)', () => {
  const dir = tempDir();
  make(dir, ['ABC-123/XABC123.mp4', 'ABC-123/ABC1234.mp4']);
  const result = addProductNumbers(dir);
  assert.strictEqual(result.conflicts.length, 0);
  assert.deepStrictEqual(tree(dir), ['ABC-123/ABC-123 ABC1234.mp4', 'ABC-123/ABC-123 XABC123.mp4']);
});

test('연-월이나 붙여 쓴 날짜는 글자가 붙은 번호로 보아 엇갈림이 된다 (1차 리뷰, #75)', () => {
  const dir = tempDir();
  make(dir, ['XYZ-999/MEET-2024-05.mp4', 'XYZ-999/TRIP-2024-0501.mp4']);
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(result.conflicts.map((item) => item.numbers).sort(), [['MEET-2024', 'XYZ-999'], ['TRIP-2024', 'XYZ-999']]);
});

test('글자가 붙은 번호 뒤에 숫자 묶음이나 화질 꼬리가 더 있어도 엇갈림으로 보고, 연-월-일만 날짜로 뺀다 (2차 리뷰, #75)', () => {
  const dir = tempDir();
  make(dir, ['XYZ-999/ABC-123-01-1080p.mp4', 'XYZ-999/ABC-123-01-02.mp4', 'XYZ-999/ZZZ-1999-12-31.mp4']);
  const result = addProductNumbers(dir);
  assert.deepStrictEqual(result.conflicts.map((item) => [path.basename(item.path), item.numbers]).sort(), [
    ['ABC-123-01-02.mp4', ['ABC-123', 'XYZ-999']],
    ['ABC-123-01-1080p.mp4', ['ABC-123', 'XYZ-999']],
  ]);
  assert.deepStrictEqual(result.renamed.map((item) => item.name).sort(), ['XYZ-999 ZZZ-1999-12-31.mp4']);
});
