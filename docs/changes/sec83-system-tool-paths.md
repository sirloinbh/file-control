# Start cmd.exe and taskkill by full System32 path (sirloinbh/shared-security#83)

## What changed

- `config.cmd` and `config.taskkill` in `src/base.js` are built from `SystemRoot`, like `tar` and `powershell`.
- `fctl ui` opens the browser with that `cmd.exe`, from the System32 folder, and stops a job with that `taskkill.exe`.

## Tests

- `test/systemTools.test.js`: every `child_process` call in `src` names its program by a full path.
