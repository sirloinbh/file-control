# 466: cp and rm say what was done when they fail midway

Issue: https://github.com/sirloinbh/file-control/issues/466

- Problem: `mv` listed the items already handled when a later item failed, `cp` and `rm` did not. A folder copy or permanent delete that failed partway left no journal step, and `cp` left an incomplete destination.
- `src/base.js`: `performEach` runs the items and adds the list to the error. `mv`, `cp` and `rm` share it.
- `src/fsOps.js`: a failed copy to a new destination is removed again, with the folders it made. Into an existing destination the error says that files may be replaced, and the step has `partial: true`.
- `src/recycle.js`: a folder that could only partly be deleted permanently has a `delete` step with `partial: true`.
- Tests: `test/undo.test.js`.
- Limit: which files of a merge were replaced is not listed.
