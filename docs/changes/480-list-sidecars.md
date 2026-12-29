# 480: sidecar files by name on the screens

Issue: https://github.com/sirloinbh/file-control/issues/480

- Problem: the web previews of the delete commands counted the sidecar files but did not name them, and the normalize and product-number screens did not mention them. A subtitle went to the Recycle Bin without being shown.
- `src/ui/screens/cleanupViews.js`: a row for each sidecar to delete, deleted or kept, with its reason.
- `src/ui/organizeResults.js`: the sidecars that are renamed with a video are named under its new name.
- Tests: `test/uiCleanupScreens.test.js`, `test/uiOrganizeResults.test.js`.
