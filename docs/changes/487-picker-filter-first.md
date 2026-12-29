# 487: the folder picker shows its filter first and names each Choose link

Issue: https://github.com/sirloinbh/file-control/issues/487

- Problem: in a folder with more than 1,000 subfolders, the name filter came after up to 2,000 links, and every pick link was just `Choose`.
- `src/ui/pickPage.js`: the note about folders that are not listed and the name filter come before the table. Each pick link has the accessible name `Choose <folder name>`, and the last column is labelled `Action`.
- Tests: `test/uiPickPage.test.js`.
