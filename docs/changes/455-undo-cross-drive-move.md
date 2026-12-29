# 455: undo moves a cross-drive mv back

Issue: https://github.com/sirloinbh/file-control/issues/455

- Problem: `mv` to another drive is journaled as `copy` and `delete`. `undo` sent the copy, the only one left, to the Recycle Bin, marked the run undone and ended without an error. For a folder it advised removing the only copy.
- `src/undo.js`: a `copy` with a later `delete` of its source is reversed as one move. The item is copied back under a temporary name, checked (names, kinds, sizes), put at its old name without overwriting, and only then removed from the other drive. Journals already on disk are handled the same way.
- When the source exists again or was not fully deleted, the destination is kept and the step is a `[mismatch]`, so `undo` can be run again.
- `cp`: a copy whose original is gone is kept too, as a `[mismatch]`.
- `src/fsOps.js`: the copy half of a move has `moved: true` in the journal.
- A relative symbolic link inside a moved folder stays relative. Before, `mv` to another drive rewrote it to a path in the deleted source (found in review).
- Test: `test/undo.test.js` with a mocked `EXDEV` between two folders. Not tried between two real drives.
- Limit: the check after the copy compares names and sizes, not bytes.
