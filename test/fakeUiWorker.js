'use strict';

// A fake job process used in jobs.test. It decides what to do by the first word of the argv received.
//   progress <n>   sends n progress lines and then sends the result
//   wait <file>    waits until file exists and then sends the result
//   echo           sends the mode and expect it received, as the outcome (#255)
//   recycle <dir>  two batches like a removal: batch N writes started-N, waits until go-N exists (without returning to the event loop) and writes ended-N (#464)
//   crash          ends leaving only standard error, with no result
//   error          sends an error message
const fs = require('node:fs');
const path = require('node:path');
const { hold, useGate } = require('../src/recycleGate');

process.once('message', ({ argv, mode, expect, gate }) => {
  const [kind, value] = argv;
  const finish = (msg) => process.send(msg, () => process.disconnect());
  if (kind === 'progress') {
    for (let i = 1; i <= Number(value); i++) process.send({ type: 'progress', line: `줄 ${i}` });
    finish({ type: 'done', outcome: { command: 'progress', result: { count: Number(value) }, report: '끝' } });
  } else if (kind === 'wait') {
    const timer = setInterval(() => {
      if (!fs.existsSync(value)) return;
      clearInterval(timer);
      finish({ type: 'done', outcome: { command: 'wait', result: null, report: '기다림 끝' } });
    }, 20);
  } else if (kind === 'recycle') {
    useGate(gate);
    const mark = (name) => path.join(value, name);
    for (const n of [1, 2]) {
      hold(() => {
        fs.writeFileSync(mark(`started-${n}`), '');
        const until = Date.now() + 60000;
        while (!fs.existsSync(mark(`go-${n}`)) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        fs.writeFileSync(mark(`ended-${n}`), '');
      });
    }
    finish({ type: 'done', outcome: { command: 'recycle', result: null, report: 'recycled' } });
  } else if (kind === 'echo') {
    finish({ type: 'done', outcome: { command: 'echo', result: { mode: mode ?? null, expect: expect ?? null }, report: 'echo' } });
  } else if (kind === 'crash') {
    process.stderr.write('망가짐\n', () => process.exit(3));
  } else {
    finish({ type: 'error', error: { name: 'FcError', message: '일부러 낸 오류' } });
  }
});
