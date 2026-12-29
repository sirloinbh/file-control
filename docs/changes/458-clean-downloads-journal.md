# 458: the journal of clean-downloads without a folder

Issue: https://github.com/sirloinbh/file-control/issues/458

- Problem: `clean-downloads` without a folder cleaned the real Downloads folder but wrote the change journal and the removal record into the current folder. `undo --target=<Downloads>` did not find the run, and could undo an older one instead.
- `src/execute.js`: the Downloads folder is looked up once, and it is both the folder the journal is kept in and the folder that is cleaned.
- Test: `test/journalLocation.test.js` runs the confirmed form from another current folder with a faked registry, and then `undo --target`.
