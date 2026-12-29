# 477: the remove commands show the progress of their scan

Issue: https://github.com/sirloinbh/file-control/issues/477

- Problem: `find-broken` and `find-duplicates` print scan progress, but the matching `remove-*` commands ran the same scan silently.
- `src/removeBroken.js`, `src/removeDuplicates.js`, `src/removeLowQuality.js`: the progress callback goes on to the scan, in the preview and in the real run. `src/lowQuality.js` reports every 100 videos, so `find-low-quality` prints progress too.
- `src/broken.js`: a line before each tar that is read to the end, which can take up to 10 minutes.
- `src/removal.js`: the per-file lines of `remove-broken` are shared (`progressHooks`), and the other two print them too. Without them, the job page would warn that a long removal may be stuck, because it now sees progress lines that stop after the scan (#476).
- A progress display that throws changes nothing (`safeProgress` in `src/base.js`).
- Tests: the three `remove*` test files check the lines of a preview and a real run.
