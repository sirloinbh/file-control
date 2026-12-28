'use strict';

// The Mark of the Web (#461): Windows keeps where a downloaded file came from in its Zone.Identifier stream, and
// SmartScreen and Office Protected View act on it. tar.exe does not copy it to what it extracts, so it is copied here.

const fs = require('node:fs');
const path = require('node:path');

const STREAM = ':Zone.Identifier';

// The mark of a file as bytes, or null when it has none (or this is not Windows).
function readMark(file) {
  if (process.platform !== 'win32') return null;
  try {
    return fs.readFileSync(`${path.resolve(file)}${STREAM}`);
  } catch {
    return null;
  }
}

// It visits every file under dir. Links to folders are followed, as tar would extract through them.
function eachFile(dir, visit, seen = new Set()) {
  let entries;
  try {
    const real = fs.realpathSync.native(dir);
    if (seen.has(real)) return;
    seen.add(real);
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(full).isDirectory();
      } catch {
        continue;
      }
    }
    if (isDir) eachFile(full, visit, seen);
    else if (entry.isFile()) visit(full);
  }
}

// What a file looks like now. It differs after tar has written the file. null for a file that cannot be looked at: one
// that was so before and still is was not written, and must not stop the extraction.
function stamp(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return null;
  }
}

// The files that are in dir before extracting, so that they are not marked afterwards.
function filesBefore(dir) {
  const before = new Map();
  eachFile(dir, (file) => before.set(file, stamp(file)));
  return before;
}

// A read-only file (an archive can ask for that) refuses a new stream, so it is made writable for the moment.
function writeMark(file, mark) {
  const { mode, atime, mtime } = fs.statSync(file);
  const readOnly = (mode & 0o200) === 0;
  if (readOnly) fs.chmodSync(file, 0o666);
  try {
    fs.writeFileSync(`${file}${STREAM}`, mark);
    // Writing a stream sets the modification time of the file, so the one from the archive is put back.
    fs.utimesSync(file, atime, mtime);
  } finally {
    if (readOnly) fs.chmodSync(file, mode);
  }
}

// Marks every file under dir that is not as it was before. Returns how many could not be marked (FAT and exFAT have no streams).
function markExtracted(dir, mark, before) {
  let failed = 0;
  eachFile(dir, (file) => {
    if (before.get(file) === stamp(file)) return;
    try {
      writeMark(file, mark);
    } catch {
      failed += 1;
    }
  });
  return failed;
}

const unmarkedNote = (count) => `${count} extracted file(s) could not be marked as downloaded (this drive may not support it), so Windows will treat them as local files.`;

module.exports = { readMark, filesBefore, markExtracted, unmarkedNote };
