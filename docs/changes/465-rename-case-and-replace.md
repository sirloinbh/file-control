# 465: rename changes case without --force and recycles what it replaces

Issue: https://github.com/sirloinbh/file-control/issues/465

- Problem: `rename Foto.txt foto.txt` was refused without `--force`, which taught people to add it. With `--force`, `rename` destroyed a different existing file, while `mv --force` recycles it.
- `src/fsOps.js`: another spelling of the item's own name needs no `--force` and is no overwrite. Another hard link of the same file is still refused. A real replacement goes through the same code and the same Recycle Bin check as `mv --force`, and the preview says where the old item goes.
- Decision: `rename --force` accepts `--permanent`, like `mv`. Without it, a volume without a Recycle Bin could not overwrite at all.
- `src/ui/flow.js`, `src/ui/jobPages.js`: for Rename the Overwrite text says that the replaced item goes to the Recycle Bin.
- `undo` of `rename --force` now brings back both files.
- Tests: `test/commands.test.js`, `test/undo.test.js`, `test/journal.test.js`, `test/uiFlow.test.js`.
