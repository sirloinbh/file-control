# 482: typed form values survive Choose folder and errors

Issue: https://github.com/sirloinbh/file-control/issues/482

- Problem: choosing a folder, or one bad value, threw away everything else typed in the form.
- `src/ui/keptForms.js` (new): the typed values in memory under a random id, for 30 minutes, at most 50 forms, each only for the form it came from.
- `src/ui/pickPage.js`: "Choose folder" is a submit button of the same form (`POST <form>/choose`). The picker carries only the id. The `ls` form has one field, so it keeps the plain link.
- `src/ui/flowPages.js`, `src/ui/screens/cleanup.js`: the form opens with the kept values, and a refused request (400) shows the form again with the values and the reason. Overwrite and permanent delete always come back unchecked, with a notice.
- Enter in a text field still previews: a hidden first submit button makes sure of it.
- `src/ui/server.js`: the secret path is added to `formaction` too. The new address has the same token and origin checks as every POST.
- Tests: `test/uiKeptForms.test.js`.
