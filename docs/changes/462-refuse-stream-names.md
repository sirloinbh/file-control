# 462: names with a colon are refused everywhere

Issue: https://github.com/sirloinbh/file-control/issues/462

- Problem: `cp r.pdf "Report: final.pdf"` looked successful, but the content went into a hidden stream (alternate data stream) of an empty file named `Report`.
- `src/fsOps.js`, `src/archive.js`: `cp`, `write`, `append`, `mkdir`, `rename` and the `unzip` folder refuse a path with a colon after the drive, in the preview too, as `mv` and `zip` did.
- Reading a stream (`cat a.txt:st`) still works.
- Test: `test/commands.test.js` (Windows).
