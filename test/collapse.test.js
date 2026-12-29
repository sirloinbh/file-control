'use strict';

const test = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The temporary folder is under the AppData of the real user folder and is refused as a protected path, so the user folder is swapped with a fake path.
test.mock.method(os, 'homedir', () => path.join(path.parse(os.tmpdir()).root, 'fc-no-such-home'));

// So that the test does not touch the user's Recycle Bin, the Recycle Bin call is swapped for a fake before commands.js is imported.
const realExecFileSync = childProcess.execFileSync;
const recycled = [];
let onRecycle = () => {};
// Behavior to intervene in the folder attribute reading (FC_ROOT) (#85). commands.js uses the function from when it was imported, so it cannot be swapped to a fake again inside a test.
let onAttributes = null;
test.mock.method(childProcess, 'execFileSync', (file, args, options) => {
  if (options?.env?.FC_ROOT !== undefined && onAttributes) onAttributes(options);
  if (options?.env?.FC_TARGET === undefined) return realExecFileSync(file, args, options);
  recycled.push(options.env.FC_TARGET);
  onRecycle(options.env.FC_TARGET);
  const filled = fs.readdirSync(options.env.FC_TARGET, { recursive: true, withFileTypes: true }).find((entry) => !entry.isDirectory());
  if (filled) throw new Error(`비어 있지 않은 폴더를 휴지통으로 보내려 함: ${filled.name}`);
  fs.rmSync(options.env.FC_TARGET, { recursive: true });
  return Buffer.alloc(0);
});
test.beforeEach(() => {
  recycled.length = 0;
  onRecycle = () => {};
  onAttributes = null;
});

const { FcError } = require('../src/commands');
const { planCollapse, applyCollapse, collapse, formatCollapse } = require('../src/collapse');
const { run } = require('../bin/fctl');

const isWindows = process.platform === 'win32';

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-collapse-'));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync.native(dir);
}

function make(dir, files) {
  for (const file of files) {
    const full = path.join(dir, file);
    if (file.endsWith('/')) {
      fs.mkdirSync(full, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, file);
    }
  }
}

// The list of files and empty folders
function tree(dir) {
  const all = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  return all
    .filter((entry) => !entry.isDirectory() || fs.readdirSync(path.join(entry.parentPath, entry.name)).length === 0)
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/') + (entry.isDirectory() ? '/' : ''))
    .sort();
}

test('폴더 하나만 이어지는 구간을 맨 위 폴더 이름으로 접는다', () => {
  const dir = tempDir();
  make(dir, ['a/b/c/f.mp4', 'a/b/c/g.mp4']);
  const result = collapse(dir);
  assert.deepStrictEqual(tree(dir), ['a/f.mp4', 'a/g.mp4']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a', 'f.mp4'), 'utf8'), 'a/b/c/f.mp4');
  assert.strictEqual(result.collapsed[0].dest, path.join(dir, 'a'));
  assert.strictEqual(recycled.length, 1);
  assert.deepStrictEqual(result.failed, []);
});

test('한 단계에 항목이 여럿이면 그 구조를 유지하고 그 아래만 접는다', () => {
  const dir = tempDir();
  make(dir, ['a/x.txt', 'a/b/c/y.txt', 'p/q/1/f1.txt', 'p/q/1/z/w/f3.txt', 'p/q/2/r/f2.txt']);
  collapse(dir);
  assert.deepStrictEqual(tree(dir), ['a/b/y.txt', 'a/x.txt', 'p/1/f1.txt', 'p/1/z/f3.txt', 'p/2/f2.txt']);
});

test('접을 것이 없으면 아무것도 바꾸지 않는다', () => {
  const dir = tempDir();
  const files = ['a/f.txt', 'b/g.txt', 'b/c/h.txt', 'top.txt'];
  make(dir, files);
  const result = collapse(dir);
  assert.deepStrictEqual(tree(dir), [...files].sort());
  assert.deepStrictEqual(result.collapsed, []);
  assert.deepStrictEqual(recycled, []);
});

test('타겟 자신은 접지 않는다', () => {
  const dir = tempDir();
  make(dir, ['only/f.txt']);
  collapse(dir);
  assert.deepStrictEqual(tree(dir), ['only/f.txt']);
});

test('숨김 파일이 있는 단계도 항목이 여럿이므로 유지한다', () => {
  const dir = tempDir();
  make(dir, ['a/Thumbs.db', 'a/b/f.txt']);
  collapse(dir);
  assert.deepStrictEqual(tree(dir), ['a/Thumbs.db', 'a/b/f.txt']);
});

test('안쪽 이름이 가운데 폴더 이름이나 맨 위 이름과 같아도 충돌하지 않는다', () => {
  const dir = tempDir();
  make(dir, ['a/b/c/b', 'a/b/c/a/x.txt', 'a/b/c/c.txt']);
  const result = collapse(dir);
  assert.deepStrictEqual(result.failed, []);
  assert.deepStrictEqual(tree(dir), ['a/a/x.txt', 'a/b', 'a/c.txt']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a', 'b'), 'utf8'), 'a/b/c/b');
});

test('끝이 빈 폴더인 구간은 사용자가 만든 구조일 수 있어 건드리지 않는다', () => {
  const dir = tempDir();
  make(dir, ['a/b/c/', 'k.txt']);
  const result = collapse(dir);
  assert.deepStrictEqual(tree(dir), ['a/b/c/', 'k.txt']);
  assert.deepStrictEqual(result.collapsed, []);
  assert.deepStrictEqual(result.skipped, []);
});

test('제품번호를 파일 이름에 넣은 뒤에는 접을 수 있다', () => {
  const dir = tempDir();
  make(dir, ['새 폴더/ABC-123/f.mp4', '자막/DEF-456/j.srt']);
  assert.strictEqual(collapse(dir).skipped.length, 2);
  run(['product-number', dir]);
  const result = collapse(dir);
  assert.deepStrictEqual(result.collapsed.map((item) => path.basename(item.top)), ['새 폴더']);
  assert.match(result.skipped[0].reason, /DEF-456/);
  assert.deepStrictEqual(tree(dir), ['새 폴더/ABC-123 f.mp4', '자막/DEF-456/j.srt']);
});

test('파일 하나에만 번호가 있으면 나머지 영상이 번호를 잃으므로 접지 않는다', () => {
  const dir = tempDir();
  const files = ['t1/ABC-123/ABC-123.jpg', 't1/ABC-123/video.mp4', 't2/ABC-123/ABC-123 a.mp4', 't2/ABC-123/bonus.mp4', 't3/ABC-123/s1/ABC-123.txt', 't3/ABC-123/s2/x.mp4', 't4/ABC-123/ABC-123-sub/f.mp4', 't4/ABC-123/g.mp4'];
  make(dir, files);
  const result = collapse(dir);
  assert.deepStrictEqual(result.collapsed, []);
  assert.deepStrictEqual(tree(dir), [...files].sort());
});

test('모든 영상에 번호가 있으면 다른 파일에 없어도 접고, 번호가 든 표기는 같은 것으로 본다', () => {
  const dir = tempDir();
  make(dir, ['t1/ABC-123/ABC-123 a.mp4', 't1/ABC-123/cover.png', 't2/ABC-123/abc-123.mp4', 't3/ABC-123/ABC-123-01.mp4', 't3/ABC-123/ＡＢＣ－１２３-02.mkv']);
  const result = collapse(dir);
  assert.deepStrictEqual(result.skipped, []);
  assert.strictEqual(result.collapsed.length, 3);
});

test('.ts는 영상일 수 있으므로 번호가 없으면 접지 않는다', () => {
  const dir = tempDir();
  make(dir, ['t/ABC-123/ABC-123.txt', 't/ABC-123/src.ts']);
  assert.match(collapse(dir).skipped[0].reason, /ABC-123/);
});

test('영상이 없으면 모든 파일에 번호가 있어야 접는다', () => {
  const dir = tempDir();
  make(dir, ['t1/ABC-123/ABC-123.txt', 't1/ABC-123/ABC-123.srt', 't2/ABC-123/ABC-123.txt', 't2/ABC-123/memo.txt']);
  const result = collapse(dir);
  assert.deepStrictEqual(result.collapsed.map((item) => path.basename(item.top)), ['t1']);
  assert.strictEqual(result.skipped.length, 1);
});

test('건너뛴 구간의 보고는 위 구간이 접힌 뒤의 위치를 적는다', () => {
  const dir = tempDir();
  make(dir, ['t/XX/x/ABC-123/f.mp4', 't/XX/y.txt']);
  for (const dryRun of [true, false]) {
    const result = collapse(dir, { dryRun });
    assert.strictEqual(result.skipped[0].path, path.join(dir, 't', 'x'));
  }
  assert.deepStrictEqual(tree(dir), ['t/x/ABC-123/f.mp4', 't/y.txt']);
});

test('잔여물은 맨 위 하나만 보고한다', () => {
  const dir = tempDir();
  make(dir, ['.fctl-new-1-2-3/.fctl-old-4-5-6/a/b/f.txt']);
  const result = collapse(dir);
  assert.deepStrictEqual(result.skipped.map((item) => path.basename(item.path)), ['.fctl-new-1-2-3']);
});

test('치운 폴더에 파일이 생기면 휴지통으로 보내지 않고 알린다', (t) => {
  const dir = tempDir();
  make(dir, ['a/b/c/f.txt']);
  const renameSync = fs.renameSync;
  let count = 0;
  let emptied;
  t.mock.method(fs, 'renameSync', (from, to) => {
    count += 1;
    renameSync(from, to);
    if (count === 2) emptied = to;
    if (count === 3) fs.writeFileSync(path.join(emptied, 'b', 'new.txt'), '새 파일');
  });
  const result = collapse(dir);
  t.mock.restoreAll();
  assert.deepStrictEqual(recycled, []);
  assert.match(result.failed[0].reason, /emptied folder contains files/);
  assert.strictEqual(fs.readFileSync(path.join(emptied, 'b', 'new.txt'), 'utf8'), '새 파일');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a', 'f.txt'), 'utf8'), 'a/b/c/f.txt');
});

test('자리표시에 다른 내용이 생겨 옮기지 못하면 사유를 그대로 알린다', (t) => {
  const dir = tempDir();
  make(dir, ['a/b/f.txt']);
  const renameSync = fs.renameSync;
  let count = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    count += 1;
    if (count >= 3) {
      fs.writeFileSync(to, '다른 내용');
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return renameSync(from, to);
  });
  const result = collapse(dir);
  t.mock.restoreAll();
  assert.doesNotMatch(result.failed[0].reason, /undefined/);
  assert.match(result.failed[0].reason, /now has other content, so it was not deleted/);
});

test('구간 아래에 잔여물이나 시스템 폴더가 있으면 접지 않는다', () => {
  const dir = tempDir();
  const files = ['a/b/.fctl-old-1-2-3/x', 'a/b/f', 'c/d/$RECYCLE.BIN/y', 'c/d/g'];
  make(dir, files);
  const result = collapse(dir);
  assert.deepStrictEqual(result.collapsed, []);
  assert.deepStrictEqual(tree(dir), [...files].sort());
  assert.strictEqual(result.skipped.filter((item) => /Not collapsed/.test(item.reason)).length, 3);
});

test('타겟 바로 아래의 잔여물을 보고한다', () => {
  const dir = tempDir();
  make(dir, ['.fctl-new-1-2-3/f.txt']);
  const result = collapse(dir);
  assert.match(result.skipped[0].reason, /leftover/);
});

test('가운데 이름을 다룰 수 없는 구간은 미리보기에서도 건너뛴다', () => {
  const dir = tempDir();
  fs.mkdirSync(`\\\\?\\${path.join(dir, 'a', 'b.', 'c')}`, { recursive: true });
  fs.writeFileSync(`\\\\?\\${path.join(dir, 'a', 'b.', 'c', 'f.txt')}`, 'x');
  for (const dryRun of [true, false]) {
    const result = collapse(dir, { dryRun });
    assert.deepStrictEqual(result.collapsed, []);
    assert.deepStrictEqual(result.failed, []);
    assert.match(result.skipped[0].reason, /interpreted differently on Windows/);
  }
});

test('보고는 위 구간까지 접힌 최종 위치를 적는다', () => {
  const dir = tempDir();
  make(dir, ['p/q/1/f.txt', 'p/q/1/z/w/g.txt']);
  const result = collapse(dir);
  assert.deepStrictEqual(tree(dir), ['p/f.txt', 'p/z/g.txt']);
  assert.match(formatCollapse(result), /Collapse: p[\\/]q[\\/]1[\\/]z[\\/]w -> p[\\/]z/);
});

test('3층 구조의 최종 위치를 실행과 미리보기 모두 맞게 적는다', () => {
  const dir = tempDir();
  make(dir, ['a/b/f.txt', 'a/b/c/d/g.txt', 'a/b/c/d/e/h/i.txt']);
  const preview = collapse(dir, { dryRun: true });
  const result = collapse(dir);
  assert.deepStrictEqual(tree(dir), ['a/c/g.txt', 'a/c/e/i.txt', 'a/f.txt'].sort());
  const dests = result.collapsed.map((item) => path.relative(dir, item.dest).replaceAll(path.sep, '/')).sort();
  assert.deepStrictEqual(dests, ['a', 'a/c', 'a/c/e']);
  assert.deepStrictEqual(preview.collapsed.map((item) => item.dest), result.collapsed.map((item) => item.dest));
});

test('안쪽 구간이 실패하면 그 구간을 품은 위 구간을 접지 않고, 따로 있는 구간은 계속한다', (t) => {
  const dir = tempDir();
  make(dir, ['p/q/1/f.txt', 'p/q/1/z/w/g.txt', 'm/n/h.txt']);
  const renameSync = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(from).endsWith(path.join('z', 'w'))) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return renameSync(from, to);
  });
  const result = collapse(dir);
  t.mock.restoreAll();
  assert.deepStrictEqual(tree(dir), ['m/h.txt', 'p/q/1/f.txt', 'p/q/1/z/w/g.txt']);
  assert.ok(result.failed.some((item) => /inner section failed/.test(item.reason)));
});

test('이름을 옮기는 사이 맨 위 이름에 파일이 생기면 덮어쓰지 않고 되돌린다', (t) => {
  const dir = tempDir();
  make(dir, ['a/b/f.txt']);
  const renameSync = fs.renameSync;
  let count = 0;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    count += 1;
    const moved = renameSync(from, to);
    if (count === 2) fs.writeFileSync(path.join(dir, 'a'), '사용자 파일');
    return moved;
  });
  const result = collapse(dir);
  mock.mock.restore();
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a'), 'utf8'), '사용자 파일');
  assert.match(result.failed[0].reason, /could not undo it either.*\.fctl-old.*EEXIST/);
  const names = fs.readdirSync(dir);
  const lifted = names.find((name) => name.startsWith('.fctl-new'));
  assert.ok(result.failed[0].reason.includes(lifted));
  assert.strictEqual(fs.readFileSync(path.join(dir, lifted, 'f.txt'), 'utf8'), 'a/b/f.txt');
});

test('사라지는 폴더 이름에 제품번호가 있으면 접지 않고, 맨 위에도 있으면 접는다', () => {
  const dir = tempDir();
  make(dir, ['새 폴더/ABC-123/f.mp4', 'XYZ-999/XYZ-999 제목/g.mp4']);
  const result = collapse(dir);
  assert.deepStrictEqual(tree(dir), ['XYZ-999/g.mp4', '새 폴더/ABC-123/f.mp4']);
  assert.match(result.skipped[0].reason, /lose the product number in the folder name: ABC-123/);
});

test('잔여물과 시스템 폴더, 링크가 든 구간은 접지 않고 보고한다', () => {
  const dir = tempDir();
  const outside = tempDir();
  make(outside, ['o.txt']);
  make(dir, ['.fctl-old-1-2-3/b/c/f.txt', '$RECYCLE.BIN/b/f.txt', 'l/m/']);
  fs.symlinkSync(outside, path.join(dir, 'l', 'm', 'lnk'), 'junction');
  const result = collapse(dir);
  assert.deepStrictEqual(result.collapsed, []);
  assert.strictEqual(result.skipped.length, 3);
  assert.ok(result.skipped.some((item) => /folder that contains a link/.test(item.reason)));
  assert.deepStrictEqual(fs.readdirSync(outside), ['o.txt']);
  assert.deepStrictEqual(recycled, []);
});

test('저장소가 들어 있으면 전체를 거부한다', () => {
  const dir = tempDir();
  make(dir, ['a/b/.git/config']);
  assert.throws(() => collapse(dir), /contains a repository/);
  assert.deepStrictEqual(tree(dir), ['a/b/.git/config']);
});

test('계획 뒤에 구간에 파일이 생기면 그 구간을 접지 않고 파일을 지키며 나머지를 계속한다', () => {
  const dir = tempDir();
  make(dir, ['a/b/c/f.txt', 'p/q/g.txt']);
  const plan = planCollapse(dir);
  fs.writeFileSync(path.join(dir, 'a', 'new.txt'), '새 파일');
  const result = applyCollapse(plan);
  assert.match(result.failed[0].reason, /folder content changed after planning/);
  assert.deepStrictEqual(tree(dir), ['a/b/c/f.txt', 'a/new.txt', 'p/g.txt']);
});

test('계획 뒤에 구간이 정션으로 바뀌면 타겟 밖을 건드리지 않는다', () => {
  const dir = tempDir();
  const outside = tempDir();
  make(outside, ['q/g.txt']);
  make(dir, ['p/q/g.txt']);
  const plan = planCollapse(dir);
  fs.rmSync(path.join(dir, 'p'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'p'), 'junction');
  const result = applyCollapse(plan);
  assert.strictEqual(result.collapsed.length, 0);
  assert.strictEqual(result.failed.length, 1);
  assert.deepStrictEqual(tree(outside), ['q/g.txt']);
  assert.deepStrictEqual(recycled, []);
});

test('각 이름 변경이 실패하면 원래 구조로 되돌린다', (t) => {
  for (const failAt of [1, 2, 3]) {
    const dir = tempDir();
    make(dir, ['a/b/c/f.txt']);
    const renameSync = fs.renameSync;
    let count = 0;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      count += 1;
      if (count === failAt) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return renameSync(from, to);
    });
    const result = collapse(dir);
    mock.mock.restore();
    assert.match(result.failed[0].reason, /EBUSY/, `${failAt}번째`);
    assert.deepStrictEqual(tree(dir), ['a/b/c/f.txt'], `${failAt}번째`);
    assert.deepStrictEqual(result.collapsed, []);
  }
  assert.deepStrictEqual(recycled, []);
});

test('되돌리지도 못하면 위치를 알린다', (t) => {
  const dir = tempDir();
  make(dir, ['a/b/c/f.txt']);
  const renameSync = fs.renameSync;
  let count = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    count += 1;
    if (count >= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return renameSync(from, to);
  });
  const result = collapse(dir);
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /could not undo it either.*\.fctl-new/);
  const lifted = fs.readdirSync(dir).find((name) => name.startsWith('.fctl-new'));
  assert.strictEqual(fs.readFileSync(path.join(dir, lifted, 'f.txt'), 'utf8'), 'a/b/c/f.txt');
});

test('되돌리기가 여러 곳에서 실패하면 남은 위치를 모두 알린다', (t) => {
  const dir = tempDir();
  make(dir, ['a/b/c/f.txt']);
  const renameSync = fs.renameSync;
  let count = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    count += 1;
    if (count >= 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return renameSync(from, to);
  });
  const result = collapse(dir);
  t.mock.restoreAll();
  assert.match(result.failed[0].reason, /\.fctl-old.*\.fctl-new/);
});

test('빈 폴더를 휴지통으로 보내지 못하면 접은 결과를 두고 잔여 폴더를 알린다', () => {
  const dir = tempDir();
  make(dir, ['a/b/c/f.txt']);
  onRecycle = () => {
    throw Object.assign(new Error('non-interactive'), { status: 75 });
  };
  const result = collapse(dir);
  assert.strictEqual(result.collapsed.length, 1);
  assert.match(result.failed[0].reason, /could not send the empty folder to the Recycle Bin.*\.fctl-old.*interactive session/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a', 'f.txt'), 'utf8'), 'a/b/c/f.txt');
  // A leftover folder is not collapsed even if run again.
  assert.strictEqual(collapse(dir).collapsed.length, 0);
});

test('다시 실행해도 더 접지 않는다', () => {
  const dir = tempDir();
  make(dir, ['a/b/c/f.txt']);
  collapse(dir);
  const again = collapse(dir);
  assert.deepStrictEqual(again.collapsed, []);
  assert.deepStrictEqual(tree(dir), ['a/f.txt']);
});

test('미리보기는 아무것도 바꾸지 않고 같은 계획을 보여 준다', () => {
  const dir = tempDir();
  make(dir, ['a/b/c/f.txt']);
  const result = collapse(dir, { dryRun: true });
  assert.deepStrictEqual(tree(dir), ['a/b/c/f.txt']);
  assert.deepStrictEqual(recycled, []);
  assert.match(formatCollapse(result), /\[Preview\] Collapse: a[\\/]b[\\/]c -> a\n\[Preview\] Collapse 1, skipped 0, failed 0/);
});

test('보호 경로는 거부한다', () => {
  assert.throws(() => collapse(process.env.SystemRoot ?? 'C:\\Windows'), FcError);
});

test('collapse 명령은 결과를 보여 주고 실패가 있으면 오류로 끝낸다', (t) => {
  const dir = tempDir();
  make(dir, ['a/b/f.txt']);
  assert.match(run(['collapse', dir, '--dry-run']), /\[Preview\] Collapse 1/);
  const mock = t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  assert.throws(() => run(['collapse', dir]), (err) => err instanceof FcError && /^1 folder chain could not be processed\./.test(err.message) && /Failed: a /.test(err.output));
  mock.mock.restore();
  assert.match(run(['collapse', dir]), /Collapse: a[\\/]b -> a\nCollapse 1, skipped 0, failed 0/);
  assert.deepStrictEqual(tree(dir), ['a/f.txt']);
});

test('collapse 명령은 잘못된 인자를 거부한다', () => {
  const dir = tempDir();
  assert.throws(() => run(['collapse']), /Usage/);
  assert.throws(() => run(['collapse', dir, 'more']), /Only one target/);
  assert.throws(() => run(['collapse', 'C:']), /drive letter/);
  assert.throws(() => run(['collapse', dir, '--force']), /--force/);
  assert.throws(() => run(['collapse', dir, '--permanent']), /--permanent/);
  assert.throws(() => run(['collapse', dir, '--remove-archives']), /used only with extract-all/);
});

// #85: collapsing makes the folder attributes those of the bottom folder, so it does not collapse a stretch that holds a hidden folder.
test('collapse는 맨 위·가운데·맨 아래 중 숨김 폴더가 있는 구간을 접지 않고, 시스템 속성만 있으면 접는다 (#85)', { skip: !isWindows && 'Windows 폴더 속성' }, () => {
  const dir = tempDir();
  make(dir, ['top/mid/leaf/a.txt', 'vis/hidleaf/b.txt', 'hidtop/x/c.txt', 'p/hidmid/q/d.txt', 'sys/inner/e.txt', 'plain/inner/f.txt']);
  for (const [flag, name] of [['+h', 'vis/hidleaf'], ['+h', 'hidtop'], ['+h', 'p/hidmid'], ['+s', 'sys/inner']]) {
    childProcess.execFileSync('attrib', [flag, path.join(dir, name)]);
  }
  const plan = planCollapse(dir);
  assert.deepStrictEqual(plan.collapses.map((item) => path.relative(dir, item.top)).sort(), ['plain', 'sys', 'top']);
  assert.deepStrictEqual(plan.skipped.map((item) => [path.relative(dir, item.path), item.reason]).sort(), [
    ['hidtop', 'Not collapsed because a folder has the hidden attribute (collapsing would give the folder attributes of the bottom folder): hidtop'],
    ['p', `Not collapsed because a folder has the hidden attribute (collapsing would give the folder attributes of the bottom folder): ${path.join('p', 'hidmid')}`],
    ['vis', `Not collapsed because a folder has the hidden attribute (collapsing would give the folder attributes of the bottom folder): ${path.join('vis', 'hidleaf')}`],
  ]);
  const result = collapse(dir);
  assert.deepStrictEqual(result.failed, []);
  assert.deepStrictEqual(tree(dir), ['hidtop/x/c.txt', 'p/hidmid/q/d.txt', 'plain/f.txt', 'sys/e.txt', 'top/a.txt', 'vis/hidleaf/b.txt']);
  // The system attribute moves along with the bottom folder to the top name.
  assert.match(childProcess.execFileSync('attrib', [path.join(dir, 'sys')], { encoding: 'utf8' }), /^\s*S\s/);
});

test('collapse는 폴더 속성을 읽지 못하면 아무것도 접지 않고 오류를 낸다 (#85)', { skip: !isWindows && 'Windows 폴더 속성' }, () => {
  const dir = tempDir();
  make(dir, ['top/leaf/a.txt']);
  onAttributes = () => {
    throw Object.assign(new Error('blocked'), { status: 3 });
  };
  assert.throws(() => collapse(dir), /Cannot check hidden and system attributes/);
  assert.deepStrictEqual(tree(dir), ['top/leaf/a.txt']);
});

test('collapse는 접을 구간이 없으면 폴더 속성을 읽지 않고, 있으면 한 번만 읽는다 (#85)', () => {
  const dir = tempDir();
  make(dir, ['a/1.txt', 'a/2.txt', 'b.txt']);
  let reads = 0;
  onAttributes = () => {
    reads += 1;
  };
  assert.deepStrictEqual(planCollapse(dir).collapses, []);
  assert.strictEqual(reads, 0);
  // Even with several stretches to collapse, it reads only once.
  make(dir, ['c/d/e.txt', 'f/g/h.txt']);
  assert.strictEqual(planCollapse(dir).collapses.length, 2);
  assert.strictEqual(reads, isWindows ? 1 : 0);
});

test('collapse는 맨 아래 폴더 안쪽의 숨김 항목으로는 막지 않고, 숨김이 그대로 따라간다 (#85 1차 리뷰)', { skip: !isWindows && 'Windows 폴더 속성' }, () => {
  const dir = tempDir();
  make(dir, ['ok/leaf/a.txt', 'ok/leaf/.hid/b.txt', 'ok/leaf/secret.txt']);
  for (const name of ['ok/leaf/.hid', 'ok/leaf/secret.txt']) childProcess.execFileSync('attrib', ['+h', path.join(dir, name)]);
  let listed;
  onAttributes = (options) => {
    listed = options.input.trim().split('\n').map((line) => Buffer.from(line, 'base64').toString('utf16le')).sort();
  };
  const result = collapse(dir);
  assert.deepStrictEqual(result.collapsed.map((item) => path.relative(dir, item.dest)), ['ok']);
  // It reads only the parent of the top folder (the target itself) and the stretch folders without the bottom one.
  assert.deepStrictEqual(listed, ['.', 'ok']);
  assert.deepStrictEqual(tree(dir), ['ok/.hid/b.txt', 'ok/a.txt', 'ok/secret.txt']);
  for (const name of ['ok/.hid', 'ok/secret.txt']) {
    const full = path.join(dir, name);
    const out = childProcess.execFileSync('attrib', [full], { encoding: 'utf8' });
    // attrib prints the attribute letters (A, H, and so on) in front of the path.
    assert.match(out.slice(0, out.indexOf(full)), /H/, name);
  }
});

test('collapse는 타겟 바로 아래가 아닌 숨김 맨 위 폴더도 부모를 읽어 알아보고 접지 않는다 (#85 2차 리뷰)', { skip: !isWindows && 'Windows 폴더 속성' }, () => {
  const dir = tempDir();
  make(dir, ['x/y.txt', 'x/z/w/f.txt']);
  childProcess.execFileSync('attrib', ['+h', path.join(dir, 'x', 'z')]);
  let listed;
  onAttributes = (options) => {
    listed = options.input.trim().split('\n').map((line) => Buffer.from(line, 'base64').toString('utf16le')).sort();
  };
  const plan = planCollapse(dir);
  assert.deepStrictEqual(listed, ['x', path.join('x', 'z')]);
  assert.deepStrictEqual(plan.collapses, []);
  assert.deepStrictEqual(plan.skipped, [{ path: path.join(dir, 'x', 'z'), reason: `Not collapsed because a folder has the hidden attribute (collapsing would give the folder attributes of the bottom folder): ${path.join('x', 'z')}` }]);
});

test('planCollapse of a long stretch reads each folder once, not once per folder of the stretch (#326)', () => {
  const dir = tempDir();
  const depth = 60;
  const folders = Array.from({ length: depth }, (_, i) => `d${i}`);
  make(dir, [`${folders.join('/')}/f.mp4`]);
  const readdir = test.mock.method(fs, 'readdirSync');
  let plan;
  try {
    plan = planCollapse(dir);
  } finally {
    readdir.mock.restore();
  }
  assert.strictEqual(plan.collapses.length, 1);
  assert.strictEqual(plan.collapses[0].folders.length, depth);
  // One walk reads each folder once; the per-folder link scan used to add about depth * depth / 2 more reads.
  assert.ok(readdir.mock.callCount() < depth * 3, `readdirSync calls: ${readdir.mock.callCount()}`);
});

test('a link below a folder of the stretch still keeps the stretch from collapsing (#326)', () => {
  const dir = tempDir();
  const outside = tempDir();
  make(dir, ['a/b/c/f.mp4']);
  fs.symlinkSync(outside, path.join(dir, 'a', 'b', 'c', 'lnk'), 'junction');
  const plan = planCollapse(dir);
  assert.strictEqual(plan.collapses.length, 0);
  assert.ok(plan.skipped.some((item) => /folder that contains a link/.test(item.reason)));
});
