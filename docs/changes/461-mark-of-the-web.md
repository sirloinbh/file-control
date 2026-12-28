# 461: files from a downloaded archive keep the Mark of the Web

- `src/zoneMark.js` (new), `src/archive.js`, `src/extract.js`: the archive's `Zone.Identifier` stream is written to every file `tar.exe` wrote, with the modification time kept and read-only files handled. A file that was there before is not marked.
- A mark that cannot be written is counted and reported; the extraction does not fail.
- To find what `tar.exe` wrote in an existing folder, the folder is read before and after, only for a marked archive. A very large destination makes such an extraction slower.
- Test: `test/zoneMark.test.js` (Windows).
