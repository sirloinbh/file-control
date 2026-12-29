# 457: full paths on the organize screens

Issue: https://github.com/sirloinbh/file-control/issues/457

- Problem: the `/organize` forms took a relative path, which is read from the folder `fctl ui` was started in. The browser never showed which folder that was.
- `src/ui/targetField.js` holds the field, the check and the `Target:` line that `/organize` and `/cleanup` share: a full local path, no protected place, no network path, no name that ends in a dot or space.
- The organize previews and results show `Target: <full path>`.
- Tests: `test/uiOrganizeScreen.test.js`.
