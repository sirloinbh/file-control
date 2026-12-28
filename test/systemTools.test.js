'use strict';

// Windows looks for a bare program name in the current folder first, so src must start every program by a full path.
// This reads the source: each child_process call has to name its program with one of the expressions below.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { config } = require('../src/base');

const SRC = path.join(__dirname, '..', 'src');

// Full paths: the config entries, Node itself, and constants built as path.join(<SystemRoot>, 'System32', ...).
const CONSTANTS = ['POWERSHELL', 'REG_EXE'];
const ALLOWED = new Set(['config.cmd', 'config.powershell', 'config.tar', 'config.taskkill', 'process.execPath', ...CONSTANTS]);

// spawn(, execFileSync(, exec( and the rest, bare or on childProcess; not a method such as regex.exec( and not a declaration.
const CALL = /(?:\bchildProcess\.|(?<![.\w]))(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\(\s*([^,)\n]+)/g;

const sources = fs.readdirSync(SRC, { recursive: true })
  .filter((name) => name.endsWith('.js'))
  .map((name) => ({ name, text: fs.readFileSync(path.join(SRC, name), 'utf8').replace(/^\s*\/\/.*$/gm, '') }));

test('every child_process call in src names its program by a full path', () => {
  const calls = sources.flatMap(({ name, text }) => [...text.matchAll(CALL)].map((match) => ({ name, program: match[1].trim() })));
  assert.ok(calls.length > 10, 'the pattern finds the calls');
  assert.deepStrictEqual(calls.filter((call) => !ALLOWED.has(call.program)), []);
});

test('the program constants are built from the Windows system folder', () => {
  for (const { name, text } of sources) {
    for (const match of text.matchAll(new RegExp(`const (${CONSTANTS.join('|')}) = (.*)`, 'g'))) {
      assert.match(match[2], /^path\.join\(process\.env\.SystemRoot \|\| 'C:\\\\Windows', 'System32', /, `${name}: ${match[1]}`);
    }
  }
  for (const program of [config.cmd, config.powershell, config.taskkill]) assert.ok(path.isAbsolute(program), program);
});
