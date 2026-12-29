# 468: undo sees a removal that was killed

Issue: https://github.com/sirloinbh/file-control/issues/468

- Problem: a removal batch writes its steps after the whole batch. A kill in the middle left up to 100 recycled files without a step, and with 0 steps plain `undo` skipped the run and reversed an older one.
- `src/undo.js`: for a run without an end line, each item of the removal record that has no outcome and no step, and is not in place any more, counts as a recycle step. Plain `undo` stops at such a run and names it; `undo --run=<id>` restores the files.
- `src/removalLog.js`: the record also has the modification time, so the right version is restored (#467).
- Tests: `test/undo.test.js` with a journal cut off after the record.
- A file that is neither in place nor in the Recycle Bin may have been moved or changed by the person after the kill. It is reported as `[irreversible]` and does not keep the run open.
