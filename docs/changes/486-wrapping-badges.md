# 486: status badges wrap inside their table cell

Issue: https://github.com/sirloinbh/file-control/issues/486

- Problem: badges could not wrap in narrow fixed-width columns. Measured in headless Edge with long names: at 640px, up to 3 badges per page ran over the next cell, by up to 393px. Some did even at 1100px.
- `src/ui/layout.js`: badges wrap. Below 760px, each table row becomes a block with the column name before each value, so no table needs a horizontal scroll.
- `src/ui/organizeResults.js`: a metadata error is plain text beside the short badge `Could not read metadata`.
- Verified: the find-duplicates, remove-duplicates, remove-broken, product-number and extract-all results at 1100, 760, 759, 640, 400 and 320px. No badge leaves its cell and no page scrolls sideways. 200% zoom of a 1280px window has the same layout as 640px.
