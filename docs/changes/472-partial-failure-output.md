# 472: the report of a partial failure on standard output

Issue: https://github.com/sirloinbh/file-control/issues/472

- Problem: when one item failed in `flatten`, `normalize`, the sort commands, `extract-all` and others, the whole report was the error message on standard error, and standard output was empty. The warning that the change journal could not be written was lost on every failure.
- `src/execute.js`: a partial failure has a one-line message (how many items failed) and keeps the report as `output`, as the remove commands already did. For `run` the message names the step that failed and why.
- The journal warning is added to the report of a partial failure, and to the message of an error that stops a command.
- `src/ui/jobPages.js` shows the short message above the result.
- Tests: `test/cli.test.js` runs the real command line.
