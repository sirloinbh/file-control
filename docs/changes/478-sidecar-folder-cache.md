# 478: sidecar lookup reads each folder once per planning pass

Issue: https://github.com/sirloinbh/file-control/issues/478

- Problem: `findSidecars` read the whole folder again for every video, so planning was quadratic in a flat folder of videos.
- `src/sidecar.js`: `sidecarFinder()` reads each folder once and indexes the names by lower-case base name. `findSidecars` uses it for a single video, so there is one rule.
- `src/sort.js`, `src/rename.js`, `src/renamePattern.js`, `src/removal.js` and `rm` (`withSidecarPaths`) use one finder per planning pass.
- Unchanged: each sidecar found is looked at on disk, and the checks right before a move or delete stay.
- Tests: `test/sidecar.test.js` counts the folder reads and compares the finder with `findSidecars`.
