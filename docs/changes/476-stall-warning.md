# 476: no stuck warning for a job that reports no progress

Issue: https://github.com/sirloinbh/file-control/issues/476

- Problem: the job page said "The job may be stuck" after a minute without a progress line, but most commands never sent one. The page pushed people to stop healthy long jobs.
- `src/ui/jobPages.js`: the warning is shown only after at least one progress line. A job that has sent none gets a neutral note.
- `mv` and `cp` of several items and `extract-all` send a line per item. A single item sends none, so a long copy of one large file does not look stuck.
- Tests: `test/uiStopJob.test.js`, `test/cli.test.js`.
