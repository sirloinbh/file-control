# 456: clean-downloads moves a video together with its sidecar files

Issue: https://github.com/sirloinbh/file-control/issues/456

- Problem: the subtitle and thumbnail of a video were missing from the list, then stayed behind with the wrong reason ("changed after the list was made"), and the next run sorted them away from the video.
- `src/cleanDownloads.js`: sidecar moves get the group and a stamp of their own, so they are listed, counted, covered by the confirmation value and moved. A video and its sidecars stay together when one of them changed before the move.
- A sidecar that is junk goes to the Recycle Bin and is not planned twice. One that is junk but kept for now holds its video in place.
- `src/sort.js`: a sidecar move names its video (`of`).
- Test: `test/cleanDownloads.test.js`.
- Limit: if the move of one sidecar fails after its video moved (a locked file), it is reported as failed and the video is not moved back, as in `sort-by`.
