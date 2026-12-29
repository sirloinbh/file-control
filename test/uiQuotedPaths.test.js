'use strict';

// A path pasted with Explorer's "Copy as path" has double quotes around it. Every path field of the four areas accepts it (#483).

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');

// Only the arguments are built here, so the paths do not have to exist.
test.mock.method(os, 'homedir', () => path.join(path.parse(os.tmpdir()).root, 'fc-no-such-home'));

const { startUi } = require('./uiClient');
const { createJobs } = require('../src/ui/jobs');
const { flowRoutes } = require('../src/ui/flowPages');
const areas = ['files', 'cleanup', 'organize', 'archive'].map((name) => require(`../src/ui/screens/${name}`));
const { checkedTarget } = require('../src/ui/targetField');

const specs = areas.flatMap((area) => area.specs);
const root = path.parse(os.tmpdir()).root;
const one = path.join(root, 'fc-483', 'a b.zip');
const two = path.join(root, 'fc-483', '한글 (1).zip');
// The fields that hold something else than a path.
const OTHER = { content: 'text "quoted"', name: 'new.txt', minHeight: '', minBitrate: '' };

function valuesOf(spec, quote) {
  return Object.fromEntries(spec.fields.map((field) => {
    if (field.kind === 'checkbox') return [field.name, ''];
    if (field.name in OTHER) return [field.name, OTHER[field.name]];
    return [field.name, field.kind === 'lines' ? `${quote(one)}\r\n\r\n  ${quote(two)}  \r\n` : quote(one)];
  }));
}

test('every command that changes files gives the same arguments for quoted and plain paths (#483)', () => {
  assert.ok(specs.length >= 17, String(specs.length));
  for (const spec of specs) {
    const plain = spec.toArgv(valuesOf(spec, (p) => p));
    assert.ok(plain.includes(one), spec.command);
    assert.deepStrictEqual(spec.toArgv(valuesOf(spec, (p) => `"${p}"`)), plain, spec.command);
    assert.deepStrictEqual(spec.toArgv(valuesOf(spec, (p) => ` " ${p} " `)), plain, spec.command);
  }
});

test('quotes do not get a path past the other checks (#483)', () => {
  assert.throws(() => checkedTarget('""'), /Enter a target folder/);
  assert.throws(() => checkedTarget('"relative"'), /must be a full path/);
  assert.throws(() => checkedTarget('"--force"'), /cannot start with a dash/);
  assert.throws(() => checkedTarget(`"${one}`), /must be a full path/, 'only a pair is removed');
  const mv = specs.find((spec) => spec.command === 'mv');
  assert.throws(() => mv.toArgv({ sources: '""\r\n', dest: one }), /one per line/);
  if (process.platform !== 'win32') return;
  assert.throws(() => checkedTarget('"\\\\server\\share"'), /Network and device paths/);
  assert.throws(() => checkedTarget('"C:\\Windows"'), /protected place/);
});

test('ls, cat and Choose folder accept a quoted path (#483)', async (t) => {
  const jobs = createJobs();
  const { server, get, post } = await startUi({ routes: new Map([...flowRoutes(jobs, specs), ...areas[0].routes(jobs)]) });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const file = __filename;
  const list = await (await get(`/files/ls?${new URLSearchParams({ dir: `"${path.dirname(file)}"` })}`)).text();
  assert.ok(list.includes(path.basename(file)));
  assert.doesNotMatch(list, /must be a full path/);
  const shown = await (await get(`/files/cat?${new URLSearchParams({ file: `"${file}"` })}`)).text();
  assert.ok(shown.includes(`<h2>${file}</h2>`));
  const chosen = await post('/files/mkdir/choose', { folder: `"${one}"`, choose: 'folder' });
  assert.strictEqual(chosen.status, 303);
  assert.strictEqual(new URL(chosen.headers.get('location'), 'http://127.0.0.1').searchParams.get('dir'), one);
});
