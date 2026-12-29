# 485: a preview does not look like a finished run

Issue: https://github.com/sirloinbh/file-control/issues/485

- Problem: a preview page had the same title, heading and green `Done.` as a finished run, and the previews of the `/organize` screens said `Moved`.
- `src/ui/jobPages.js`: a preview (also the new preview a run makes when the folder changed) is titled `Preview: <screen title>` and starts with "Preview only. Nothing has been changed yet." A run is titled `Result: <screen title>`.
- `src/ui/organizeResults.js`: the cards and headings of a preview use the future (`To move`, `To collapse`, `To rename`).
- Tests: `test/uiFlowPages.test.js`, `test/uiOrganizeResults.test.js`.
