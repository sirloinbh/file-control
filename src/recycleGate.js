'use strict';

// The agreement between the UI server and its job process about when a job may be ended (#464).
// Ending PowerShell in the middle of a Recycle Bin move leaves some files in neither the folder nor the Recycle Bin (measured in #97), so a stop must wait for the move.
//
// The job process runs its command synchronously, so it cannot receive a message, and a message it sends can arrive too late. So both sides use two marker files in a folder of the job:
// - The job process writes `busy` before a Recycle Bin move and then looks for `stop`. If `stop` is there, it ends itself without starting the move. After the move it removes `busy` and looks for `stop` again.
// - The server writes `stop` and then looks for `busy`. If `busy` is there, it does not kill anything: the job process ends itself after the move.
// Each side writes its own marker before it looks for the other one, so at least one of them always sees the other, and a move is never started and killed at the same time.
// Outside a job process (the CLI, tests) there is no folder, and hold() only runs the function.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FcError } = require('./base');

const BUSY = 'busy';
const STOP = 'stop';

// ---- the job process ----

let gate = null;
let depth = 0;

// exit is swapped in tests.
function useGate(dir, { exit = () => process.exit(0) } = {}) {
  gate = typeof dir === 'string' ? { dir, exit } : null;
  depth = 0;
}

const stopRequested = () => fs.existsSync(path.join(gate.dir, STOP));

// Runs fn, which moves something to or from the Recycle Bin and records it. Calls can be nested: a stop takes effect only outside the outermost one, so a batch is recorded before the process ends.
function hold(fn) {
  if (gate === null) return fn();
  if (depth === 0) {
    try {
      fs.writeFileSync(path.join(gate.dir, BUSY), '');
    } catch (err) {
      // The server removes the folder when it no longer waits for this job, so nothing new may start.
      if (err.code === 'ENOENT') return gate.exit();
      throw new FcError(`Could not tell the UI server that a Recycle Bin move starts, so nothing was moved (${err.code}).`);
    }
  }
  depth += 1;
  try {
    if (depth === 1 && stopRequested()) return undefined; // The process ends below, before anything is moved.
    return fn();
  } finally {
    depth -= 1;
    if (depth === 0) {
      // In this order: a stop written after the look finds no busy marker, so the server ends the process itself.
      fs.rmSync(path.join(gate.dir, BUSY), { force: true });
      if (stopRequested()) gate.exit();
    }
  }
}

// ---- the server ----

function createGate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fctl-job-'));
  return {
    dir,
    // Asks the job process to end at the next safe point. It returns true when a Recycle Bin move is running, so the process must not be killed.
    requestStop() {
      fs.writeFileSync(path.join(dir, STOP), '');
      return fs.existsSync(path.join(dir, BUSY));
    },
    remove() {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Two empty files in the temporary folder.
      }
    },
  };
}

module.exports = { createGate, hold, useGate };
