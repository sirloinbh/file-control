# 475: rm and extract-all in batches

Issue: https://github.com/sirloinbh/file-control/issues/475

- Problem: `rm` started one PowerShell per target and said nothing until the end. 200 files took about two minutes. `extract-all --remove-archives` started two per archive.
- `src/recycle.js`: `rm` sends plain files that follow each other through `recycleFiles`, up to 100 at once. Each file is stamped right before its batch, and PowerShell checks the stamp again. Folders, links and paths that lead through a link still go one at a time, and the order of the targets stays.
- A file that cannot be sent does not stop the others of its batch. After the batch the command ends with an error that names the failures and what was handled.
- `src/journal.js`: `recordPending` writes the files into the change journal before the first batch. A process killed inside a batch has no step for them, and `undo` finds them in this record (#468).
- `src/extract.js`: the Recycle Bin setting is read once, and the originals go in batches after the extraction. Each one is checked again (same file, extracted folder still there).
- Tests: `test/recycleStates.test.js`, `test/extractRemove.test.js`, `test/undo.test.js`.
