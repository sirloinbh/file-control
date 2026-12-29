# 470: a photo with the name of a video

Issue: https://github.com/sirloinbh/file-control/issues/470

- Problem: `sort-photos` left out the photo of a Live Photo pair (`IMG_0001.JPG` and `IMG_0001.MOV`) without a word, because an image with a video's name counts as its sidecar.
- Rule: such an image is moved like any photo when it has a date taken. Without one it looks like the video's thumbnail, so it stays and is listed as `Left with its video`.
- `src/sort.js`: sidecars are looked at after the videos. One whose video stays is counted or listed, so every file is in the report. The rule gets `video` for a sidecar whose video it ignored.
- `clean-downloads`: the sidecar of a video on the junk list stays and is listed.
- Tests: `test/sortPhotos.test.js`, `test/sort.test.js`, `test/cleanDownloads.test.js`.
