# 488: README and CLAUDE.md match what undo, find and du do

Issue: https://github.com/sirloinbh/file-control/issues/488

- Problem: four README sections said `There is no undo` for commands that `fctl undo` reverses, the full examples of `find` and `du` used a path the tool refuses, and CLAUDE.md said that fctl cannot search by condition.
- README: the four sentences link to the Undo section. The examples use `D:\Videos`.
- CLAUDE.md: points agents to `fctl find`, `fctl du` and `fctl find-same-content`.
- `src/execute.js`: the comment on leftover arguments no longer says that the command cannot be undone.
