# 463: say that the copy is complete when the source cannot be deleted

Issue: https://github.com/sirloinbh/file-control/issues/463

- Problem: when `mv` to another drive copied everything but a locked file kept the source from being deleted, the user saw only `EBUSY`. The destination, the only complete copy, looked like a failed partial one.
- `src/fsOps.js`: the error says that the destination is complete and must be kept, and that what is left of the source may be incomplete. The same text is used when `--force` replaced a destination, with the place of the previous one.
- The journal records the deletion with `partial: true`. `undo` leaves both sides alone while the source is still there; after the rest of it is deleted, `undo` moves the copy back.
- Test: `test/undo.test.js`, `test/commands.test.js` with a mocked `EXDEV` and a failing delete. Not tried between two real drives.
