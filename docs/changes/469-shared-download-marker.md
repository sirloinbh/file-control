# 469: one list of download names

Issue: https://github.com/sirloinbh/file-control/issues/469

- Problem: the sort commands and `clean-downloads` had a short list of their own and never looked for a marker file. A paused `big.mkv` went to Videos and `big.mkv.aria2` to Other, so aria2 could not go on.
- `src/sort.js` now uses `DOWNLOAD_MARKER` and `markerFinder` from `src/downloadMarker.js`, and keeps only `.tmp` and `.temp` itself. A video stays when one of its sidecars is still downloading.
- `src/junk.js` takes its list from the same file (`BROWSER_TAILS`). The list itself did not change: a torrent or a download manager may go on after weeks, so its files are not junk.
- Tests: `test/sort.test.js`, `test/cleanDownloads.test.js`.
