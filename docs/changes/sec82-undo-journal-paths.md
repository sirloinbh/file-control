# Check the paths of a journal before undo follows it (sirloinbh/shared-security#82)

## What changed

- `undo` follows a journal only if its recorded folder is a full local path.
- A step is touched only if each of its paths is a full local path, and the protected-path check now runs on the real path (links, junctions and short names resolved).
- A move, copy, write or create step on a file with no recorded size and time is reported as a mismatch.

## Decision: journals are not signed

No per-user key (HMAC) was added. It would mean a key file to create and keep, and every journal written before it, or on another account or machine, could no longer be undone. With the checks above a journal cannot reach a protected place, and undo never overwrites or permanently deletes. Revisit this if journals are ever followed without a person asking for it.

## Tests

- `test/undoPaths.test.js`: relative base, relative, prefixed and short-name step paths, a junction, and a file step without a size and time.
