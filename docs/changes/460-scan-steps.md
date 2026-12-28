# 460: run the shipped secret and blocked-package scans in CI

- `.github/workflows/ci.yml`: `node .standards/ioc-scan.mjs` and `node .standards/secret-scan.mjs` run before `npm test` in both required jobs.
- Both pass on the current tree; the pull request run confirms it on the Windows runner.
