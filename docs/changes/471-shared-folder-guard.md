# 471: one rule for the folders to leave whole

Issue: https://github.com/sirloinbh/file-control/issues/471

- Problem: the sort commands and `find-junk` / `remove-junk` had a weaker copy of the folder guard. `sort-by --recursive` took a portable program (an executable and its DLLs) apart.
- `src/guards.js`: `nestedGuards` holds the rule once: program folders by name, project marker files, an executable and a DLL together, and the hidden attribute. `flatten`, `normalize`, `rename-pattern`, the sort commands and junk use it.
- An executable and a DLL directly in the target are still sorted, because downloads look like that.
- `find-junk` and `remove-junk` now list each folder they leave whole.
- Reading the hidden attribute starts PowerShell once per run. It is skipped when no file lies in a subfolder.
- Tests: `test/sort.test.js`, `test/junk.test.js`.
