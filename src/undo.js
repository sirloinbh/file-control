'use strict';

// `fctl undo` (#397): shows the recent journal runs (#396) and reverses one of them, step by step, in the opposite order of the original steps.
//
// The rules that keep it from losing a file:
// - A step is reversed only when the item is still as the journal left it (a file keeps its size and modification time). Otherwise the step is reported as a mismatch and not touched.
// - Nothing is overwritten: a move goes back only if the old name is free, and a restore from the Recycle Bin only if the original path is free.
// - A restore from the Recycle Bin takes only the version that the step sent there (same size and modification time), not another one deleted from the same path (#467).
// - Restores that follow each other go to PowerShell in batches (#474). Each step is still marked from its own result.
// - A file that a step created is sent to the Recycle Bin, not deleted. A folder is removed only when it is empty.
// - A move to another drive (a copy step and the delete of its source) goes back as one move: the item is copied back first and only then removed from the other drive (#455).
//   A copy whose original is gone is never removed, because it may be the only one left.
// - A step that cannot be reversed (a permanent delete, something a step replaced) is reported as irreversible, and does not stop the rest.
// - A run that was killed during a removal may have sent files to the Recycle Bin without a step. The removal record names them, so they are treated as steps too, and a plain undo stops at such a run (#468).
// - What was reversed is written back into the journal, so a run is never reversed twice and a second try continues where the first stopped.

const fs = require('node:fs');
const path = require('node:path');
const { FcError, safeProgress } = require('./base');
const { asidePath, copyAcross } = require('./fsOps');
const { remove } = require('./recycle');
const { restoreFromRecycleBin } = require('./recycle');
const { hold } = require('./recycleGate');
const { moveWithoutOverwrite } = require('./safeMove');
const journal = require('./journal');
const { protectedPathReason } = require('./ui/protectedPath');

const LIST_LIMIT = 20;

// The number of items restored with one PowerShell run, the same as for a removal (FILE_BATCH in src/recycle.js).
const RESTORE_BATCH = 100;

const exists = (p) => Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));

// The items of the removal record of a killed run that may be in the Recycle Bin without a step, as recycle steps: no outcome, no step, not restored by an earlier undo, and the file is not there as it was recorded.
// A batch writes its steps and outcomes only after it ends, so a kill in the middle leaves up to one batch like this.
// Items that were never sent are still in place, so they are left out. The seq is text, so it never equals the seq of a recorded step.
function pendingRemovals(read) {
  if (read.end || !Array.isArray(read.removal?.items)) return [];
  const settled = new Set((read.outcomes ?? []).map((update) => update.index));
  const recorded = new Set(read.steps.filter((step) => step.op === 'recycle').map((step) => step.path));
  return read.removal.items.flatMap((item, index) => {
    const seq = `pending-${index}`;
    if (settled.has(index) || recorded.has(item.path) || read.reversed.has(seq)) return [];
    // Records written before the time was kept (#468) can only say whether the file is there.
    const stamp = item.mtimeMs === undefined ? undefined : { size: item.size, mtimeMs: item.mtimeMs };
    // A journal can come from somewhere else, so a path that is not local is not even looked at here. reverse() refuses it.
    if (journal.isLocalPath(item.path) && exists(item.path) && (stamp === undefined || unchanged({ stamp }, item.path, { dryRun: false }) === null)) return [];
    return [{ seq, pending: true, op: 'recycle', path: item.path, stamp, time: read.removal.createdAt }];
  });
}

// The runs in the journal folder, newest first: { id, file, command, startedAt, steps, status, undone, pending }. pending is the number of files a killed removal may have sent without a step.
function listRuns({ dir = journal.journalDir(), limit = LIST_LIMIT } = {}) {
  const runs = [];
  for (const file of journal.listJournals(dir)) {
    if (runs.length >= limit) break;
    const read = journal.readJournal(file);
    if (!read.run) continue;
    runs.push({
      id: read.run.runId,
      file,
      command: read.run.command,
      startedAt: read.run.startedAt,
      steps: read.steps.length,
      // A journal with no end line belongs to a process that was killed.
      status: read.end ? read.end.status : 'interrupted',
      undone: read.undone,
      pending: read.undone ? 0 : pendingRemovals(read).length,
    });
  }
  return runs;
}

function formatRuns(runs) {
  if (runs.length === 0) return 'No runs are recorded in the journal of this folder. The journal is in the folder the command worked on: run undo from there, or give --target=<folder>.';
  return runs.map((run) => `${run.id}  ${run.startedAt}  ${run.command.padEnd(14)}  ${String(run.steps).padStart(4)} steps  ${run.status}${run.pending ? `  (${run.pending} more removed without a step)` : ''}${run.undone ? '  (undone)' : ''}`).join('\n');
}

// The run to undo: the one named by id (a prefix is enough), otherwise the newest run that is not undone, not itself an undo, and changed something.
function pickRun(id, dir) {
  const runs = listRuns({ dir, limit: Infinity });
  if (id !== undefined) {
    const found = runs.filter((run) => run.id.startsWith(id));
    if (found.length === 0) throw new FcError(`No run with the id ${id} in the journal. Run undo --list to see the runs.`);
    if (found.length > 1) throw new FcError(`The id ${id} matches several runs. Give more characters.`);
    return found[0];
  }
  const latest = runs.find((run) => !run.undone && run.command !== 'undo' && (run.steps > 0 || run.pending > 0));
  if (!latest) throw new FcError('There is no run to undo here. Run undo --list to see the runs, from the folder the command worked on or with --target=<folder>.');
  // What the run really did is not certain, so the person looks at it first. Moving on to an older run would reverse something else without saying so.
  if (latest.pending > 0) {
    throw new FcError(`The newest run ${latest.id} (${latest.command}, ${latest.startedAt}) was interrupted while it sent files to the Recycle Bin, and ${latest.pending} of them may be there without a step in the journal. Nothing was reversed. Look at undo --run=${latest.id} --dry-run, then run undo --run=${latest.id}. To reverse an older run instead, choose it from undo --list with --run=ID.`);
  }
  return latest;
}

// What undo sees on disk. A real run looks at the disk, because each step really happened before the next is looked at.
// A preview (--dry-run) changes nothing, so it keeps an overlay of what the earlier steps of the plan would have done (paths that would exist again, paths that would be gone),
// and looks through it. Without it, the plan of a run that needs its folders back first (flatten) would report mismatches that the real run does not have.
function makeView(dryRun) {
  const added = new Set();
  const gone = new Set();
  const restored = [];
  const real = (p) => Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));
  const isUnder = (dir, p) => p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
  return {
    dryRun,
    added,
    exists: (p) => (dryRun ? added.has(p) || (!gone.has(p) && real(p)) : real(p)),
    // The folder a path goes into. In a preview, a folder that a planned restore brings back (with what was inside it) counts as there.
    parentExists(p) {
      const dir = path.dirname(p);
      return this.exists(dir) || (dryRun && restored.some((r) => dir === r || isUnder(r, dir)));
    },
    isEmptyFolder(p) {
      if (!dryRun) return fs.lstatSync(p).isDirectory() && fs.readdirSync(p).length === 0;
      if (added.has(p)) return true;
      const children = fs.lstatSync(p).isDirectory() ? fs.readdirSync(p).map((name) => path.join(p, name)).filter((c) => !gone.has(c)) : [p];
      return children.length === 0 && ![...added].some((a) => path.dirname(a) === p);
    },
    // Records in the overlay what a step of the plan would do.
    plan(step) {
      if (!dryRun) return;
      const drop = (p) => (added.has(p) ? added.delete(p) : gone.add(p));
      if (step.op === 'move') {
        drop(step.to);
        added.add(step.from);
        gone.delete(step.from);
      } else if (step.op === 'recycle') {
        added.add(step.path);
        restored.push(step.path);
      } else if (['copy', 'write', 'create', 'create-dir'].includes(step.op)) drop(step.to ?? step.path);
    },
  };
}

// Whether `p` is still what the step left: a file with the recorded size, modification time and file ID (if the file system gave one), or any folder or link.
// A file for which the step recorded no size and time cannot be compared, so it counts as changed.
function unchanged(step, p, view) {
  // Something the plan itself puts there is not on disk yet.
  if (view.dryRun && view.added.has(p)) return null;
  let stat;
  try {
    stat = fs.lstatSync(p, { bigint: true });
  } catch {
    return 'it is gone';
  }
  const stamp = step.stamp;
  if (stamp === undefined) return stat.isFile() ? 'the journal has no size and time for this file' : null;
  if (!stat.isFile()) return 'it is no longer a file';
  if (Number(stat.size) !== stamp.size || Math.floor(Number(stat.mtimeNs / 1000000n)) !== stamp.mtimeMs) return 'it was changed after the run';
  if (stamp.ino !== undefined && stat.ino !== 0n && String(stat.ino) !== stamp.ino) return 'it was replaced by another file after the run';
  return null;
}

// A rename that only changed the case: the old spelling is the same item, so it goes back by a plain rename.
function caseOnly(from, to) {
  if (from.toLowerCase() !== to.toLowerCase()) return false;
  const one = fs.lstatSync(from, { bigint: true, throwIfNoEntry: false });
  const two = fs.lstatSync(to, { bigint: true, throwIfNoEntry: false });
  return Boolean(one && two) && one.ino !== 0n && one.ino === two.ino && one.dev === two.dev;
}

const done = (message) => ({ status: 'done', message });
const mismatch = (message) => ({ status: 'mismatch', message });
const irreversible = (message) => ({ status: 'irreversible', message });

// The copy steps of a run that are half of a move to another drive: Map { copy step -> its delete step, or undefined when the source was not (fully) deleted }.
// Journals written before the moved flag are recognized by the later delete of the same path, or by the command (only mv copies this way).
function crossMoves(run, steps) {
  const pairs = new Map();
  steps.forEach((step, i) => {
    if (step.op !== 'copy') return;
    const removal = steps.slice(i + 1).find((later) => later.op === 'delete' && later.path === step.from);
    if (removal || step.moved || run.command === 'mv') pairs.set(step, removal);
  });
  return pairs;
}

// Throws unless copy holds what original holds: the same names, kinds and file sizes. What a link leads to is not compared.
function checkCopy(original, copy) {
  const from = fs.lstatSync(original);
  const to = fs.lstatSync(copy, { throwIfNoEntry: false });
  const same = to && (from.isSymbolicLink() || (from.isDirectory() ? to.isDirectory() : to.isFile() && to.size === from.size));
  if (!same) throw new FcError(`The copy of ${original} is not complete, so nothing was moved back`);
  if (from.isDirectory()) for (const name of fs.readdirSync(original)) checkCopy(path.join(original, name), path.join(copy, name));
}

// Moves an item back to the drive it came from, without overwriting. It returns a note for the report ('' when all went well).
// The copy is made under a temporary name beside the old place, so a copy that fails or is cut off never looks like the item itself, and the old name is taken only by a complete copy.
function moveBackAcross(step) {
  try {
    // The two places can be on one drive now (a drive that was mounted elsewhere).
    if (!moveWithoutOverwrite(step.to, step.from)) throw new FcError(`${step.from} exists again, so ${step.to} was not moved back`);
    return '';
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
  }
  const temporary = asidePath(step.from);
  copyAcross(step.to, temporary);
  try {
    checkCopy(step.to, temporary);
    const why = unchanged(step, step.to, { dryRun: false });
    if (why) throw new FcError(`${step.to}: ${why}, so it was not moved back to ${step.from}`);
    if (!journal.quiet(() => moveWithoutOverwrite(temporary, step.from))) throw new FcError(`${step.from} exists again, so ${step.to} was not moved back`);
  } catch (err) {
    fs.rmSync(temporary, { recursive: true, force: true });
    throw err;
  }
  journal.record('copy', { from: step.to, to: step.from, moved: true });
  try {
    fs.rmSync(step.to, { recursive: true, force: true });
  } catch (err) {
    return ` (${step.from} is complete, but ${step.to} could not be fully deleted (${err.code}); delete what is left of it yourself)`;
  }
  journal.record('delete', { path: step.to });
  return '';
}

// The reverse of a move to another drive.
function reverseCrossMove(step, view) {
  const why = unchanged(step, step.to, view);
  if (why) return mismatch(`${step.to}: ${why}, so it was not moved back to ${step.from}`);
  if (view.exists(step.from)) return mismatch(`${step.from} exists again or was not fully deleted, so ${step.to} was not moved back (undo never overwrites). Keep ${step.to}: it may be the only complete copy`);
  if (!view.parentExists(step.from)) return mismatch(`The folder ${path.dirname(step.from)} no longer exists, so ${step.to} was not moved back`);
  const note = view.dryRun ? '' : moveBackAcross(step);
  return done(`Move back: ${step.to} -> ${step.from}${note}`);
}

// What became of a recycle step, from the result of its own item in a batch of restoreFromRecycleBin.
function restoreOutcome(step, { status, reason }) {
  const note = step.stamp === undefined ? ' (the journal has no size and time for it, so this is the version deleted last from that path; check that it is the right one)' : '';
  if (status === 'ok') return done(`Restore from the Recycle Bin: ${step.path}${note}`);
  if (step.pending && (status === 'other' || status === 'notfound')) return irreversible(`${step.path}: the run was killed, and this file is neither in place nor in the Recycle Bin. It may have been moved or deleted after the run`);
  if (status === 'other') return mismatch(`${step.path}: the Recycle Bin only has other versions deleted from that path, so nothing was restored`);
  if (status === 'ambiguous') return mismatch(`${step.path}: the Recycle Bin has several versions that fit this step equally well, so nothing was restored; restore the right one by hand`);
  if (status === 'unknown') return mismatch(`It is unknown whether ${step.path} was restored from the Recycle Bin (${reason}). Check the folder and the Recycle Bin`);
  if (status === 'failed') return mismatch(`${step.path} is in the Recycle Bin, but Windows did not restore it; restore it by hand`);
  return mismatch(`${step.path} is not in the Recycle Bin any more (emptied or restored by hand), so it could not be restored`);
}

// The reverse of one step. A recycle step that can be restored gives the status 'restore', and undo() does the restore. In a preview it only says what it would do, through the overlay of the earlier planned steps.
function reverse(step, view, crossMove = false) {
  // A journal is a file in a folder, so whatever it names is checked before anything is touched: only full local paths, and nothing that is,
  // or through a link or a short name leads, into a protected place.
  for (const p of [step.from, step.to, step.path]) {
    if (p === undefined) continue;
    if (!journal.isLocalPath(p)) return mismatch(`${p}: not touched because it is not a full local path`);
    const reason = protectedPathReason(p);
    if (reason !== null) return mismatch(`${p}: not touched because it is a protected path (${reason})`);
  }
  if (crossMove) return reverseCrossMove(step, view);
  const act = (verb, fn) => {
    if (!view.dryRun) fn();
    return done(verb);
  };
  switch (step.op) {
    case 'move': {
      const why = unchanged(step, step.to, view);
      if (why) return mismatch(`${step.to}: ${why}, so it was not moved back to ${step.from}`);
      if (!view.dryRun && caseOnly(step.from, step.to)) return act(`Move back: ${step.to} -> ${step.from}`, () => journal.rename(step.to, step.from));
      if (view.exists(step.from)) return mismatch(`${step.from} exists again, so ${step.to} was not moved back (undo never overwrites)`);
      if (!view.parentExists(step.from)) return mismatch(`The folder ${path.dirname(step.from)} no longer exists, so ${step.to} was not moved back`);
      const note = step.replaced ? ' (the file it replaced earlier is not restored)' : '';
      return act(`Move back: ${step.to} -> ${step.from}${note}`, () => {
        if (!moveWithoutOverwrite(step.to, step.from)) throw new FcError(`${step.from} exists again, so ${step.to} was not moved back`);
      });
    }
    case 'copy':
    case 'write':
    case 'create': {
      const target = step.to ?? step.path;
      if (step.existed) return irreversible(`${target} was there before the run and changed, so the earlier content cannot be restored`);
      // The original of a cp was removed after the run, so this copy may be the only one left.
      if (step.op === 'copy' && step.from !== undefined && !view.exists(step.from)) return mismatch(`${target} was not removed because its original ${step.from} is gone, so it may be the only copy`);
      // Only a folder is recorded without a size and time. A file in that state is reported as a mismatch by unchanged().
      if (step.stamp === undefined && !fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) return irreversible(`${target} is a folder made by ${step.op}; remove it yourself if you do not want it`);
      const why = unchanged(step, target, view);
      if (why) return mismatch(`${target}: ${why}, so it was not removed`);
      return act(`Send to the Recycle Bin: ${target}`, () => remove([target], { checkVolume: false }));
    }
    case 'create-dir': {
      if (!view.exists(step.path)) return mismatch(`${step.path}: it is gone`);
      if (!view.isEmptyFolder(step.path)) return mismatch(`${step.path} is not an empty folder now, so it was not removed`);
      return act(`Remove the empty folder: ${step.path}`, () => fs.rmdirSync(step.path));
    }
    case 'recycle': {
      // A pending item may never have been sent: the person may have moved or changed the file after the kill. When the Recycle Bin does not have it, there is nothing to try again, so it is settled and does not keep the run open.
      if (step.pending && view.exists(step.path)) return irreversible(`${step.path}: the run was killed, and another or a changed file is there now, so nothing was restored. If the run removed the earlier file, it is in the Recycle Bin`);
      if (view.exists(step.path)) return mismatch(`${step.path} exists again, so nothing was restored from the Recycle Bin (undo never overwrites)`);
      if (!view.parentExists(step.path)) return mismatch(`The folder ${path.dirname(step.path)} no longer exists, so ${step.path} was not restored`);
      if (view.dryRun) return done(`Restore from the Recycle Bin${step.pending ? ', if it is there' : ''}: ${step.path}`);
      // The caller restores it together with its neighbours and settles it with restoreOutcome.
      return { status: 'restore' };
    }
    case 'restore':
      return irreversible(`${step.path} was restored from the Recycle Bin by an undo; delete it again by hand if you do not want it`);
    case 'delete':
      return irreversible(`${step.path} ${step.partial ? 'may be partly' : 'was'} deleted permanently and cannot be restored`);
    default:
      return mismatch(`Unknown step in the journal: ${step.op} (seq ${step.seq})`);
  }
}

const failedStep = (err, step) => mismatch(err instanceof FcError ? err.message : `Could not reverse step ${step.seq}: ${err.code ?? err.message}`);

// The report line of one step.
const stepLine = (step, dryRun) => `${step.status === 'done' ? (dryRun ? '[Preview] ' : '') : `[${step.status}] `}${step.message}`;

// It reverses one run. Returns { run, dryRun, steps: [{ seq, op, status, message }], undone }.
// status: done, mismatch (state changed, not touched), irreversible (cannot be reversed), skipped (already reversed by an earlier undo).
// Each reversed step is written into the journal right away (a batch of restores right after its PowerShell run), so a crash in the middle keeps what was done.
// If onProgress(line) is given, a real run of several steps passes on one line per step, and one before each batch of restores (#474).
function undo({ id, dryRun = false, dir = journal.journalDir(), onProgress } = {}) {
  const run = pickRun(id, dir);
  const read = journal.readJournal(run.file);
  if (read.undone) throw new FcError(`The run ${run.id} was already undone.`);
  const untrusted = journal.untrustedReason(run.file, read.run);
  if (untrusted !== null) throw new FcError(untrusted);
  const view = makeView(dryRun);
  const results = [];
  const moves = crossMoves(read.run, read.steps);
  const pairedDeletes = new Set(moves.values());
  // The pending items belong to the batch that was cut off, so they come after every recorded step.
  const steps = [...read.steps, ...pendingRemovals(read)].reverse();
  const total = steps.filter((step) => !read.reversed.has(step.seq) && !pairedDeletes.has(step)).length;
  const progress = dryRun || total < 2 ? undefined : safeProgress(onProgress);
  let settled = 0;
  const settle = (step, result, outcome) => {
    Object.assign(result, outcome);
    settled += 1;
    if (outcome.status !== 'mismatch') {
      if (dryRun) view.plan(moves.has(step) ? { ...step, op: 'move' } : step);
      else journal.markUndone(run.file, [step, moves.get(step)].filter(Boolean).map((s) => s.seq), false);
    }
    progress?.(`${settled}/${total} ${stepLine(result, dryRun)}`);
  };
  // The recycle steps that wait to be restored together: { step, result }. Their results already have their place in the report.
  let batch = [];
  const flush = () => {
    const waiting = batch;
    batch = [];
    if (waiting.length === 0) return;
    if (waiting.length > 1) progress?.(`Restoring ${waiting.length} items from the Recycle Bin...`);
    // The marks are written in the same hold, so a stop from the UI ends the job with the journal complete (#464).
    hold(() => {
      let answers;
      let error;
      try {
        answers = restoreFromRecycleBin(waiting.map(({ step }) => ({ path: step.path, stamp: step.stamp, time: Date.parse(step.time) })));
      } catch (err) {
        error = err;
      }
      waiting.forEach(({ step, result }, i) => settle(step, result, error ? failedStep(error, step) : restoreOutcome(step, answers[i])));
    });
  };
  // Whether the batch holds the same path as p or a folder above it. Then what is at p is known only after the batch.
  const dependsOnBatch = (p) => {
    if (batch.length === 0 || !journal.isLocalPath(p)) return false;
    const waiting = new Set(batch.map(({ step }) => path.resolve(step.path).toLowerCase()));
    for (let at = path.resolve(p).toLowerCase(); ; at = path.dirname(at)) {
      if (waiting.has(at)) return true;
      if (at === path.dirname(at)) return false;
    }
  };
  for (const step of steps) {
    if (read.reversed.has(step.seq)) {
      results.push({ seq: step.seq, op: step.op, status: 'skipped', message: `Step ${step.seq} was already reversed` });
      continue;
    }
    // The delete half of a move to another drive is reversed together with its copy step, which comes next.
    if (pairedDeletes.has(step)) continue;
    // Any other step may depend on what the batch puts back.
    if (step.op !== 'recycle' || batch.length === RESTORE_BATCH || dependsOnBatch(step.path)) flush();
    let outcome;
    try {
      outcome = reverse(step, view, moves.has(step));
    } catch (err) {
      outcome = failedStep(err, step);
    }
    const result = { seq: step.seq, op: step.op };
    results.push(result);
    if (outcome.status === 'restore') batch.push({ step, result });
    else settle(step, result, outcome);
  }
  flush();
  const clean = results.every((r) => r.status !== 'mismatch');
  if (!dryRun && clean) journal.markUndone(run.file, [], true);
  return { run, dryRun, steps: results, undone: !dryRun && clean };
}

function formatUndo(result) {
  const count = (status) => result.steps.filter((s) => s.status === status).length;
  const lines = result.steps.map((s) => stepLine(s, result.dryRun));
  const head = `${result.dryRun ? 'Plan to undo' : 'Undo of'} run ${result.run.id} (${result.run.command}, ${result.run.startedAt})`;
  const tail = `${count('done')} ${result.dryRun ? 'would be reversed' : 'reversed'}, ${count('mismatch')} not touched because the state changed, ${count('irreversible')} cannot be reversed${count('skipped') ? `, ${count('skipped')} already reversed earlier` : ''}.`;
  return [head, ...lines, tail].join('\n');
}

module.exports = { undo, listRuns, formatRuns, formatUndo };
