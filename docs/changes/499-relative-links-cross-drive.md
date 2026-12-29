# 499: relative links keep working after a cross-drive move

Issue: https://github.com/sirloinbh/file-control/issues/499

- Problem: `mv` to another drive copies with `fs.cpSync`, which rewrites a relative symbolic link to an absolute path into the source. The source is deleted next, so a link to a file inside the moved folder broke.
- `src/fsOps.js` `keepInnerLinks`: after the copy, a link whose target is inside the moved folder gets its own relative text back. A link to a place outside keeps the absolute path. `undo` uses the same copy.
- Junctions are copied as folders, as before.
- Test: `test/undo.test.js`, with two folders that act as two drives.
- Limit: an absolute link into the moved folder still leads to the old place.
