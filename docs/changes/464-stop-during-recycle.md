# 464: a stop waits for the current Recycle Bin move

Issue: https://github.com/sirloinbh/file-control/issues/464

- Problem: "Stop job" and Ctrl+C in `fctl ui` killed PowerShell at any moment. A Recycle Bin move ended midway can leave files in neither place.
- `src/recycleGate.js` (new): the job process and the server agree through two marker files in a temporary folder per job. Messages are not enough, because the job process runs its command synchronously and a message can arrive after the kill.
- `src/recycle.js`, `src/removal.js`: every move to or from the Recycle Bin, and every batch together with its record, runs inside `hold()`. After a stop the job process ends itself there, before the next move or batch.
- `src/ui/jobs.js`, `src/ui/server.js`: during a move nothing is killed. Ctrl+C waits without a time limit and says so, and a second Ctrl+C does not end the server.
- `src/ui/jobPages.js`: the status page says it is finishing the current Recycle Bin move, warns next to "Stop job" for jobs that recycle, and offers a forced end only on a separate page with a confirmation.
- Tests: `test/recycleGate.test.js`, `test/uiStopJob.test.js` (a fake Recycle Bin and a fake job process).
- Limits: closing the console window, or Ctrl+C on a plain `fctl rm` in a terminal, still ends PowerShell with it.
