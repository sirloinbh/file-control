'use strict';

// Runs the real restore script (RESTORE_SCRIPT) with real PowerShell on a fake Recycle Bin inside a temporary folder (#467).
// Only the line that opens the real Recycle Bin is replaced, by a list of objects that point to $R and $I files the test wrote.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { restoreFromRecycleBin, RESTORE_SCRIPT } = require('../src/recycle');
const journal = require('../src/journal');

const skip = process.platform !== 'win32' && 'PowerShell';
const OPEN = '$bin = (New-Object -ComObject Shell.Application).NameSpace(10)';
const FAKE = String.raw`$items = @(foreach ($r in [IO.Directory]::GetFileSystemEntries($env:FC_FAKE_BIN, '$R*')) {
  $o = [pscustomobject]@{ Path = $r; Name = [IO.Path]::GetFileName($env:FC_RESTORE) }
  $o | Add-Member ScriptMethod ExtendedProperty { param($n)
    if ($n -eq 'System.Recycle.DeletedFrom') { return [IO.Path]::GetDirectoryName($env:FC_RESTORE) }
    return [DateTime]::FromFileTimeUtc([BitConverter]::ToInt64([IO.File]::ReadAllBytes($this.Path.Replace('$R', '$I')), 16)) }
  $o | Add-Member ScriptMethod InvokeVerb { param($v) Move-Item -LiteralPath $this.Path -Destination $env:FC_RESTORE }
  $o })
$bin = [pscustomobject]@{}
$bin | Add-Member ScriptMethod Items { return $items }`;
assert.strictEqual(RESTORE_SCRIPT.split(OPEN).length, 2);
const script = RESTORE_SCRIPT.replace(OPEN, () => FAKE);

const T0 = Date.parse('2026-05-01T10:00:00Z');

// versions: [{ content (a file) or folder: true, mtime, deleted }]. Returns the original path, a restore function and the stamps of the versions.
function setup(name, versions) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-restore-467-')));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const stamps = versions.map(({ content, folder, mtime, deleted }, i) => {
    const item = path.join(bin, `$R${i}ABCDE${path.extname(name)}`);
    if (folder) fs.mkdirSync(item);
    else fs.writeFileSync(item, content);
    fs.utimesSync(item, new Date(mtime), new Date(mtime));
    if (deleted !== undefined) {
      const info = Buffer.alloc(28);
      info.writeBigInt64LE(2n, 0);
      info.writeBigInt64LE(BigInt(deleted) * 10000n + 116444736000000000n, 16);
      fs.writeFileSync(item.replace('$R', '$I'), info);
    }
    return journal.stampOf(item);
  });
  const target = path.join(dir, name);
  const restore = (options) => {
    process.env.FC_FAKE_BIN = bin;
    try {
      return restoreFromRecycleBin(target, { ...options, script }).status;
    } finally {
      delete process.env.FC_FAKE_BIN;
    }
  };
  return { target, stamps, restore };
}

test('of two deleted versions the one with the recorded size and time comes back', { skip }, () => {
  const { target, stamps, restore } = setup('report.txt', [
    { content: 'old', mtime: T0 + 123, deleted: T0 + 1000 },
    { content: 'newer', mtime: T0 + 5000, deleted: T0 + 6000 },
  ]);
  assert.strictEqual(restore({ stamp: stamps[0], time: T0 + 1000 }), 'ok');
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'old');
  // The older version is gone from the bin now, and the newer one is not taken for it.
  fs.rmSync(target);
  assert.strictEqual(restore({ stamp: stamps[0], time: T0 + 1000 }), 'other');
  assert.ok(!fs.existsSync(target));
});

test('of versions with the same size and time the one deleted closest to the step comes back, and a tie is ambiguous', { skip }, () => {
  const same = (content, deleted) => ({ content, mtime: T0, deleted });
  const close = setup('a.txt', [same('one', T0 + 1000), same('two', T0 + 9000)]);
  assert.strictEqual(close.restore({ stamp: close.stamps[0], time: T0 + 2000 }), 'ok');
  assert.strictEqual(fs.readFileSync(close.target, 'utf8'), 'one');
  const tie = setup('a.txt', [same('one', T0 + 1000), same('two', T0 + 3000)]);
  assert.strictEqual(tie.restore({ stamp: tie.stamps[0], time: T0 + 2000 }), 'ambiguous');
  const unknown = setup('a.txt', [same('one'), same('two')]);
  assert.strictEqual(unknown.restore({ stamp: unknown.stamps[0], time: T0 }), 'ambiguous');
  assert.ok(!fs.existsSync(tie.target) && !fs.existsSync(unknown.target));
});

test('a folder is compared by its time, and an item without a stamp comes back as the latest version', { skip }, () => {
  const folder = setup('photos', [{ folder: true, mtime: T0, deleted: T0 + 1000 }, { folder: true, mtime: T0 + 7000, deleted: T0 + 8000 }]);
  assert.strictEqual(folder.restore({ stamp: folder.stamps[0], time: T0 + 1000 }), 'ok');
  assert.strictEqual(fs.statSync(folder.target).mtimeMs, T0);
  const old = setup('a.txt', [{ content: 'one', mtime: T0, deleted: T0 + 1000 }, { content: 'two', mtime: T0, deleted: T0 + 9000 }]);
  assert.strictEqual(old.restore(), 'ok');
  assert.strictEqual(fs.readFileSync(old.target, 'utf8'), 'two');
  const none = setup('a.txt', []);
  assert.strictEqual(none.restore({ stamp: { size: 1, mtimeMs: T0 }, time: T0 }), 'notfound');
});
