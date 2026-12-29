# 467: undo restores the version its run deleted

Issue: https://github.com/sirloinbh/file-control/issues/467

- Problem: a `recycle` step held only a path, and the restore took the newest Recycle Bin item with that path. Undo of an older run could bring back a newer version and report success.
- `src/journal.js`, `src/recycle.js`: a `recycle` step now has the size and modification time of the file (for a folder or link, its modification time), read right before the move.
- `src/recycle.js`: the restore script only takes an item that matches. Of several, it takes the one deleted closest to the step. The deletion time comes from the `$I` file beside the item, which is in UTC.
- `src/undo.js`: only other versions, or a tie, is a `[mismatch]`, and the run can be undone again later. A step from an old journal restores the version deleted last, with a note.
- Tests: `test/restore.test.js` runs the real script with real PowerShell on a fake bin in a temporary folder; `test/undo.test.js` covers the undo side.
- Limit: not tried against the real Recycle Bin.
