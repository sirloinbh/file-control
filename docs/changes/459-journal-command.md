# Take the journal command from the parsed arguments (#459)

## What changed

- The journal header takes the command and the arguments from the parsed command line, not from the first word. An option before the command no longer changes the recorded command.
- The content of `write` and `append` stays out of the journal wherever the options stand; only the file path is kept.
- An `undo` that starts with `--target` is recorded as an undo, so the next undo does not reverse it.

## Tests

- `test/journal.test.js`: options before the command for `write`, `rename` and `undo`.

## Notes

Journal files written before this change are not edited. Look in old `.fctl-journal` folders if a `write` or `append` was run with an option first.
