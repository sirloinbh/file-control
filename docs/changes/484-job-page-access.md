# 484: the running-job page works from the keyboard and with a screen reader

Issue: https://github.com/sirloinbh/file-control/issues/484

- Problem: the job page reloaded every second with no way to pause it, and Stop job came after the menu and the notices. Each reload restarts the keyboard focus and the reading, so stopping a wrong job was hard.
- `src/ui/jobPages.js`: the page reloads every 5 seconds. "Pause automatic refresh" opens `/job?id=...&auto=off`, which has a Refresh link and a Resume link instead. Stop job is the first control of the content.
- `src/ui/layout.js`: every page starts with a "Skip to the content" link, visible when it has the focus.
- Tests: `test/uiJobPages.test.js`, `test/ui.test.js`.
