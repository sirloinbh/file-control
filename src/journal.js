'use strict';

// The change journal (#396). Every command that changes files writes one journal file per run, listing each change that really happened
// (moved from -> to, created, copied, sent to the Recycle Bin, deleted), in order, so a later `undo` (#397) can walk it backwards.
//
// Format: JSON Lines, one JSON object per line, so a crash or a failure midway still leaves every step that already happened.
//   {"type":"run","version":1,"runId","command","args","cwd","startedAt"}   the first line, written together with the first step
//   {"type":"step","seq","op","time", ...}                                   one line per change
//   {"type":"undo-step","seq"} / {"type":"undone"}                   added by `undo` (#397)
//   (ops written by undo itself: restore { path } for an item put back from the Recycle Bin)
//   {"type":"end","status":"ok"|"failed","error?","steps","endedAt"}         the last line (missing if the process was killed)
// ops: move { from, to }, copy { from, to }, create-dir { path }, write { path, append }, create { path, source? } (made by extraction or compression),
//      recycle { path, stamp } (the stamp is what the item was right before it went, see stampOf), delete { path } (permanent).
// A move to another drive is two steps: copy { from, to, moved: true } and then delete { path: from }. Undo reverses the two as one move (#455).
// partial: true on that delete means the source was only partly deleted, so `to` is the only complete copy (#463).
// partial: true on any other step means the command failed in the middle of it: the copy or the output is not complete, or a folder was only partly deleted (#466).
// A move with replaced:true overwrote an existing item (the old content is gone). create/write/copy with existed:true changed something that was already there,
// so a reverse replay must not delete it. Fields named source may be relative; every other path is absolute.
//
// Removal records (#415): remove-* commands write { type: "removal", kind, createdAt, target, count, items } before they send anything to the Recycle Bin
// (every item { path, size, mtimeMs, reason, outcome: "pending", details? }), and rm and extract-all do the same for the files they send in batches (#475), then { type: "removal-outcome", updates: [{ index, outcome, error? }] } lines as the batches finish.
// This replaces the separate fctl-removed-*.json file.
//
// Where (#415): a hidden folder .fctl-journal inside the folder the command worked on, chosen by the command (see journalBase in src/execute.js):
// the target of a whole-target command, the folder of the item for rename / mkdir / write / zip output, the destination folder for mv and cp,
// the common ancestor of the paths for rm. FCTL_JOURNAL_DIR, when set, replaces it (tests use it). Walkers never list the folder (src/walk.js).
// A run that changes nothing (a preview, a read-only command, a command that failed before its first change) writes no file.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const JOURNAL_VERSION = 1;
const STAMPED = new Set(['move', 'copy', 'write', 'create']);
const JOURNAL_FILE = /^fctl-journal-\d{4}-\d{2}-\d{2}-\d{6}-\d{3}-[0-9a-f]{8}\.jsonl$/;

let active = null;

const JOURNAL_FOLDER = '.fctl-journal';

// The journal folder for work done in `base` (default: the current folder).
function journalDir(base = process.cwd()) {
  if (process.env.FCTL_JOURNAL_DIR) return path.resolve(process.env.FCTL_JOURNAL_DIR);
  // `node --test` runs a test file without the helper of `npm test`, so a test still never writes a journal into a folder it did not make.
  if (process.env.NODE_TEST_CONTEXT) return path.join(os.tmpdir(), 'fctl-test-journal');
  return path.join(path.resolve(base), JOURNAL_FOLDER);
}

function current() {
  return active;
}

const pad = (value, width = 2) => String(value).padStart(width, '0');

function stamp(now) {
  return `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

// It is written for a person to read too, so the time carries the local zone, not UTC.
function localTime(now) {
  const offset = -now.getTimezoneOffset();
  const zone = `${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return `${stamp(now).slice(0, 10)}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${zone}`;
}

function append(run, object, { durable = false } = {}) {
  try {
    if (run.file === undefined) {
      // A link or junction named .fctl-journal would send the journal somewhere else, so only a real folder is used.
      const existing = fs.lstatSync(run.dir, { throwIfNoEntry: false });
      if (existing && !existing.isDirectory()) throw Object.assign(new Error('the journal folder is a link or a file'), { code: 'EJOURNAL' });
      fs.mkdirSync(run.dir, { recursive: true });
      run.file = path.join(run.dir, `fctl-journal-${stamp(run.startedAt)}-${pad(run.startedAt.getMilliseconds(), 3)}-${run.runId}.jsonl`);
      const header = { type: 'run', version: JOURNAL_VERSION, runId: run.runId, command: run.command, args: run.redacted ?? run.args, cwd: process.cwd(), base: realFolder(path.dirname(run.dir)), startedAt: localTime(run.startedAt) };
      fs.appendFileSync(run.file, `${JSON.stringify(header)}\n`);
    }
    fs.appendFileSync(run.file, `${JSON.stringify(object)}\n`);
    if (durable) flush(run.file);
  } catch (err) {
    // The files were already changed, so a journal that cannot be written must not stop the command. It is reported at the end.
    run.error ??= `${err.code ?? err.message}`;
  }
}

// Starts recording. Nested calls (a command run from inside a command) join the outer run.
function begin(command, args = [], { redacted, base } = {}) {
  if (active) {
    active.depth += 1;
    return active;
  }
  active = { command, args, dir: journalDir(base), runId: crypto.randomBytes(4).toString('hex'), startedAt: new Date(), steps: 0, depth: 1, muted: 0, redacted };
  return active;
}

// Ends recording. error is the error the command ended with, if any. It returns { file, steps, error } for the outermost call, else null.
function finish(run, error) {
  if (!run || run !== active) return null;
  run.depth -= 1;
  if (run.depth > 0) return null;
  active = null;
  if (run.file !== undefined) {
    const end = { type: 'end', status: error ? 'failed' : 'ok', steps: run.steps, endedAt: localTime(new Date()) };
    if (error) end.error = String(error.message ?? error);
    append(run, end);
  }
  return { file: run.file, steps: run.steps, error: run.error };
}

// The real path of a folder (so a junction and a plain path compare equal); the path itself if it cannot be resolved.
function realFolder(folder) {
  try {
    return fs.realpathSync.native(folder);
  } catch {
    return path.resolve(folder);
  }
}

// Whether p names one place on a local drive, whatever the current folder is: C:\x (absolute elsewhere). A relative, drive-relative or rooted
// path, a \\?\, UNC or device path, and a name with a ':' (NTFS stream syntax) are not. fctl records only paths of this form.
function isLocalPath(p) {
  if (typeof p !== 'string') return false;
  if (process.platform !== 'win32') return path.isAbsolute(p);
  return /^[A-Za-z]:[\\/]/.test(p) && !p.slice(2).includes(':');
}

// Why a journal file must not be trusted by undo, or null (#415). A journal now sits in the folder it describes, so a folder that came from somewhere else
// (a download, a copy of a folder) can carry a journal written by someone else or for another place. undo only follows a journal that records the folder it sits in.
// Where FCTL_JOURNAL_DIR or the test run sends every journal to one folder, there is nothing to compare.
function untrustedReason(file, header) {
  if (process.env.FCTL_JOURNAL_DIR || process.env.NODE_TEST_CONTEXT) return null;
  const actual = realFolder(path.dirname(path.dirname(path.resolve(file))));
  if (typeof header?.base !== 'string') return `The journal ${file} does not say which folder it was written for, so it is not followed.`;
  // A relative base would name whatever folder undo is run from.
  if (!isLocalPath(header.base)) return `The journal ${file} does not give the full local path of its folder (${header.base}), so it is not followed.`;
  if (realFolder(header.base).toLowerCase() !== actual.toLowerCase()) return `The journal ${file} was written for ${header.base} but sits in ${actual} (the folder was copied or moved), so it is not followed.`;
  return null;
}

// It flushes a file to the disk, so a record that must exist before a removal is not lost to a crash.
function flush(file) {
  const fd = fs.openSync(file, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Writes a removal record before the first item is sent (record) or the outcome of a batch (outcome). A record that cannot be written throws, because nothing may be removed without it.
function writeRemoval(line) {
  const run = active;
  if (!run) throw new Error('No journal run is open.');
  append(run, line, { durable: true });
  if (run.error !== undefined) throw new Error(run.error);
  return run.file;
}

// The record of files that rm and extract-all are about to send in batches (#475). A run that is killed in the middle of a batch has no step for its files, and undo then finds them here (#468).
// Unlike the record of the remove commands, one that cannot be written does not stop the command: the run says at its end that the journal could not be written.
// It returns { settle, close }. settle takes the outcomes of a batch: [{ index, outcome: 'removed' | 'failed' | 'unknown', error? }]; an unknown one stays pending, so undo still looks for it.
// close, called once at the end, writes every file that was never sent as failed, so that only a kill or an unknown outcome leaves a file pending.
function recordPending(kind, files) {
  if (!active || active.muted > 0 || files.length === 0) return { settle: () => {}, close: () => {} };
  const write = (line) => {
    try {
      writeRemoval(line);
    } catch {
      // It is in run.error.
    }
  };
  const items = files.map((file) => ({ path: file, size: stampOf(file)?.size, mtimeMs: stampOf(file)?.mtimeMs, reason: kind, outcome: 'pending' }));
  write({ type: 'removal', version: 1, kind, createdAt: localTime(new Date()), count: items.length, items });
  const open = new Set(items.keys());
  const settle = (updates) => {
    for (const { index } of updates) open.delete(index);
    const known = updates.filter((update) => update.outcome !== 'unknown');
    if (known.length > 0) write({ type: 'removal-outcome', updates: known });
  };
  return { settle, close: () => settle([...open].map((index) => ({ index, outcome: 'failed', error: 'Not sent to the Recycle Bin' }))) };
}

// What tells one version of an item from another: the size, modification time and file ID of a file (ino: 0 means the file system gives no ID), or only the time of a folder or link.
// undefined if it cannot be read.
function stampOf(p) {
  try {
    const stat = fs.lstatSync(p, { bigint: true });
    const mtimeMs = Math.floor(Number(stat.mtimeNs / 1000000n));
    return stat.isFile() ? { size: Number(stat.size), mtimeMs, ...(stat.ino === 0n ? {} : { ino: String(stat.ino) }) } : { mtimeMs };
  } catch {
    return undefined;
  }
}

// Records one change that already happened. Paths are written as absolute paths.
function record(op, fields = {}) {
  const run = active;
  if (!run || run.muted > 0) return;
  const step = { type: 'step', seq: run.steps + 1, op, time: localTime(new Date()) };
  for (const [key, value] of Object.entries(fields)) step[key] = typeof value === 'string' && key !== 'source' && key !== 'kind' ? path.resolve(value) : value;
  // The size and modification time of a file the step left behind, so `undo` can tell whether it was changed after the run (#397).
  const left = fields.to ?? fields.path;
  if (typeof left === 'string' && STAMPED.has(op)) {
    // Only a file gets one. Without a stamp undo has nothing to compare and treats the item as unchanged only for folders.
    const stamp = stampOf(left);
    if (stamp?.size !== undefined) step.stamp = stamp;
  }
  run.steps += 1;
  append(run, step);
}

// Runs fn without recording its own changes. A caller that records one summary step itself (extraction records "created", not the move out of a temporary folder) uses it.
function quiet(fn) {
  const run = active;
  if (run) run.muted += 1;
  try {
    return fn();
  } finally {
    if (run) run.muted -= 1;
  }
}

// renameSync that records the move. Callers that rename with it keep renameSync's behavior, including overwriting.
function rename(from, to, extra = {}) {
  // A case-only rename finds the item itself under the new name, which is not a replacement.
  const before = fs.lstatSync(to, { bigint: true, throwIfNoEntry: false });
  const self = before && fs.lstatSync(from, { bigint: true, throwIfNoEntry: false });
  const replaced = Boolean(before) && !(self && self.ino !== 0n && self.ino === before.ino && self.dev === before.dev);
  fs.renameSync(from, to);
  record('move', { from, to, ...(replaced ? { replaced: true } : {}), ...extra });
}

// Reads a journal file back: { run, steps, end }. A missing end means the process ended without finishing (a crash or a kill).
function readJournal(file) {
  const result = { run: undefined, steps: [], end: undefined, reversed: new Set(), undone: false };
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // A line cut off by a crash is the end of what was recorded.
      break;
    }
    if (entry.type === 'run') result.run = entry;
    else if (entry.type === 'step') result.steps.push(entry);
    else if (entry.type === 'end') result.end = entry;
    else if (entry.type === 'undo-step') result.reversed.add(entry.seq);
    else if (entry.type === 'undone') result.undone = true;
    else if (entry.type === 'removal') result.removal = entry;
    else if (entry.type === 'removal-outcome') (result.outcomes ??= []).push(...entry.updates);
  }
  return result;
}

// `undo` marks what it reversed in the journal itself: one line per reversed step, and a last line when the whole run is undone, so a run is never reversed twice.
function markUndone(file, seqs, whole) {
  const time = localTime(new Date());
  const lines = seqs.map((seq) => JSON.stringify({ type: 'undo-step', seq, time }));
  if (whole) lines.push(JSON.stringify({ type: 'undone', time }));
  if (lines.length > 0) fs.appendFileSync(file, `${lines.join('\n')}\n`);
}

// The journal files, newest first.
function listJournals(dir = journalDir()) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((name) => JOURNAL_FILE.test(name)).sort().reverse().map((name) => path.join(dir, name));
}

module.exports = { begin, finish, current, untrustedReason, isLocalPath, stampOf, record, recordPending, writeRemoval, quiet, rename, readJournal, markUndone, listJournals, journalDir, JOURNAL_FILE, JOURNAL_VERSION, JOURNAL_FOLDER };
