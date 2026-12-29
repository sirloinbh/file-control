# 473: one list of options without a value

Issue: https://github.com/sirloinbh/file-control/issues/473

- Problem: a recipe step with `rename-pattern --date-prefix` was refused as an unknown option, because `src/recipe.js` had a list of its own.
- `src/commandTable.js` holds the options without a value (`SWITCHES`) next to those with one. `src/execute.js` and `src/recipe.js` read both from there; a recipe still refuses the forbidden ones.
- Test: `test/recipe.test.js` checks every allowed option of every step command.
