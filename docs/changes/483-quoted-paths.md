# 483: every UI path field accepts a quoted path

Issue: https://github.com/sirloinbh/file-control/issues/483

- Problem: Explorer's "Copy as path" adds double quotes. Only the archive screens removed them; the others said that a full path is not full.
- `src/ui/protectedPath.js`: `unquotePath` removes the spaces and one pair of quotes. The file, cleanup, organize and archive screens, `ls`, `cat` and "Choose folder" use it, before all other path checks.
- Tests: `test/uiQuotedPaths.test.js` checks every path field of every command that changes files.
