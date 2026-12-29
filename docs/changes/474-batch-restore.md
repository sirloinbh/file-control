# 474: undo restores Recycle Bin items in batches and shows progress

Issue: https://github.com/sirloinbh/file-control/issues/474

- Problem: undo started one PowerShell per recycle step, and each one listed the whole Recycle Bin. 500 files took minutes with no output.
- `src/recycle.js`: `restoreFromRecycleBin` takes a list. The script reads the paths from standard input, lists the bin once and prints one status line per path. The rules for choosing the version (#467) are the same. Items without a status line, because PowerShell ended early, are `unknown`.
- `src/undo.js`: recycle steps that follow each other are restored up to 100 at a time, and each step is marked from its own status. Any other step, the same path again, or an item inside a folder of the batch first ends the batch.
- `src/execute.js`: undo prints progress: one line per step and one before each batch.
- Tests: `test/restore.test.js` runs the real script with real PowerShell on a fake bin in a temporary folder; `test/undo.test.js` covers the batches, marks and progress with a fake.
- Limits: not tried against the real Recycle Bin. Files that a copy or `write` created still go to the Recycle Bin one at a time. If undo is killed inside a batch, up to 100 restored files are not marked yet, and the next undo reports them as already there.
