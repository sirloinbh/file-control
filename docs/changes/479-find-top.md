# 479: fctl find --top=N

Issue: https://github.com/sirloinbh/file-control/issues/479

- Problem: `fctl find` prints every match with the count and total last, so a cut-off output can lose the summary.
- `src/find.js`: `--top=N` lists the first N files after sorting, then the number not shown. The count and total still cover every match.
- `src/commandTable.js`: `--top` belongs to `find` and `du`.
- The help and README show `--sort=size --top=10` for the largest and `--sort=date --top=10` for the newest files.
- Without `--top`, the output is the same as before. The Search form of the web UI does not have the option.
- Tests: `test/find.test.js`.
