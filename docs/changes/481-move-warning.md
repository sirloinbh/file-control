# 481: one statement about replaced items on the Move screen

Issue: https://github.com/sirloinbh/file-control/issues/481

- Problem: the preview of Move with Overwrite said in one place that the replaced item goes to the Recycle Bin and in two others that it cannot be restored.
- `src/ui/flow.js`: `mv` counts as a command that recycles what it replaces, as `rename` does, unless `--permanent` is given. The confirmation box and the "Will be overwritten" table both use it. The other commands keep their warning.
- Tests: `test/uiFlow.test.js`, `test/uiFlowPages.test.js`.
