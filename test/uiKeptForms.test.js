'use strict';

// Typed form values survive "Choose folder" and a refused request (#482). A server with fake jobs: no command runs.

const test = require('node:test');
const assert = require('node:assert');
const { startUi } = require('./uiClient');
const { createKeptForms, KEPT_ID } = require('../src/ui/keptForms');
const { flowRoutes } = require('../src/ui/flowPages');
const { pickRoutes } = require('../src/ui/pickPage');
const files = require('../src/ui/screens/files');
const archive = require('../src/ui/screens/archive');
const cleanup = require('../src/ui/screens/cleanup');

const PICKED = 'D:\\picked & <b>';
const folder = (dir) => ({ path: dir, parent: 'D:\\', protected: null, folders: [{ name: 'sub', path: `${dir}\\sub`, protected: null }], links: [], files: 0, size: 0, hiddenFolders: 3 });
const pickSources = { listDrives: () => ['D:\\'], commonPlaces: () => [], browseFolder: folder };

async function serve(t) {
  const jobs = { starts: [], running: () => null, start: (argv) => { jobs.starts.push(argv); return { id: 'j1' }; } };
  const specs = [...files.specs, ...archive.specs, ...cleanup.specs];
  const ui = await startUi({ routes: new Map([...flowRoutes(jobs, specs), ...cleanup.routes(jobs), ...pickRoutes(pickSources)]) });
  t.after(() => new Promise((resolve) => ui.server.close(resolve)));
  return { ...ui, jobs };
}

const unescape = (text) => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');
const linkTo = (body, text) => unescape(body.match(new RegExp(`<a href="([^"]*)">(?:<strong>)?${text}`))[1]);
const SOURCES = Array.from({ length: 40 }, (_, i) => `D:\\videos\\한글 ${i} & "x".mp4`).join('\r\n');

test('choosing a folder keeps what was typed in the other fields (#482)', async (t) => {
  const { get, post, jobs } = await serve(t);
  const form = await (await get('/files/mv')).text();
  assert.match(form, /<button type="submit" formaction="\/files\/mv\/choose" name="choose" value="dest">Choose folder<\/button>/);
  // Enter uses the first submit button of the form, so that one must not be "Choose folder".
  assert.ok(form.indexOf('class="default-submit"') < form.indexOf('formaction='));

  const chosen = await post('/files/mv/choose', { choose: 'dest', sources: SOURCES, dest: 'D:\\start', force: 'on' });
  assert.strictEqual(chosen.status, 303);
  const picker = chosen.headers.get('location');
  assert.match(picker, /^\/pick\?/);
  assert.ok(!picker.includes('videos'), 'the address does not carry the typed values');
  const kept = new URL(picker, 'http://x').searchParams.get('kept');
  assert.match(kept, KEPT_ID);

  // The id goes along through a subfolder, the name filter and the pick itself.
  const start = await (await get(picker)).text();
  assert.ok(start.includes(`<input type="hidden" name="kept" value="${kept}">`));
  const sub = await (await get(linkTo(start, 'sub'))).text();
  assert.ok(linkTo(sub, 'Choose this folder').includes(`kept=${kept}`));
  const back = await (await get(`/files/mv?${new URLSearchParams({ kept, dest: PICKED })}`)).text();
  assert.ok(unescape(back).includes(SOURCES), 'the sources are still there');
  assert.ok(back.includes('name="dest" value="D:\\picked &amp; &lt;b&gt;"'));
  assert.doesNotMatch(back, /checked/, 'Overwrite comes back off');
  assert.match(back, /Turned off again, so tick it if you still want it: Overwrite\./);
  assert.strictEqual(jobs.starts.length, 0);
});

test('the secret path is added to the button address (#482, #328)', async (t) => {
  const { base, cookie } = await serve(t);
  const body = await (await fetch(new URL('files/mv', base), { headers: { cookie } })).text();
  assert.ok(body.includes(`formaction="${new URL(base).pathname}files/mv/choose"`));
});

test('kept values belong to one form, and a lost id says so (#482)', async (t) => {
  const { get, post } = await serve(t);
  const picker = (await post('/files/cp/choose', { choose: 'dest', sources: 'D:\\secret.txt', dest: '' })).headers.get('location');
  const kept = new URL(picker, 'http://x').searchParams.get('kept');
  for (const id of [kept, 'x'.repeat(22)]) {
    const body = await (await get(`/files/mv?${new URLSearchParams({ kept: id, dest: 'D:\\d' })}`)).text();
    assert.ok(!body.includes('secret'));
    assert.match(body, /no longer kept/);
    assert.ok(body.includes('value="D:\\d"'), 'the picked folder is still filled in');
  }
  // An option that is not dangerous comes back as it was.
  const unzip = (await post('/archive/extract-all/choose', { choose: 'target', removeArchives: 'on' })).headers.get('location');
  const id = new URL(unzip, 'http://x').searchParams.get('kept');
  assert.match(await (await get(`/archive/extract-all?${new URLSearchParams({ kept: id, target: 'D:\\d' })}`)).text(), /name="removeArchives" value="on" checked/);
});

test('the choose address needs the token and this origin, and a real folder field (#482)', async (t) => {
  const { post, get } = await serve(t);
  assert.strictEqual((await post('/files/mv/choose', { token: 'wrong', choose: 'dest' })).status, 403);
  assert.strictEqual((await post('/files/mv/choose', { choose: 'dest' }, { headers: { origin: 'http://evil.example' } })).status, 403);
  assert.strictEqual((await get('/files/mv/choose')).status, 405);
  const wrong = await post('/files/mv/choose', { choose: 'sources', sources: 'D:\\a' });
  assert.strictEqual(wrong.status, 400);
  assert.ok((await wrong.text()).includes('D:\\a'));
});

test('a refused request shows the form again with the typed values and the reason (#482)', async (t) => {
  const { post, jobs } = await serve(t);
  const cases = [
    ['/files/mv/preview', { sources: `${SOURCES}\r\nrelative.txt`, dest: 'D:\\d', force: 'on' }, [SOURCES, 'value="D:\\d"']],
    ['/files/write/preview', { file: 'notes.txt', content: 'line 1\r\n<b>line 2' }, ['value="notes.txt"', 'line 1\r\n<b>line 2']],
    ['/files/mv/run', { sources: SOURCES, dest: 'D:\\d' }, [SOURCES]],
    ['/cleanup/find/start', { target: 'relative', larger: '5MB' }, ['value="relative"', 'value="5MB"']],
    ['/cleanup/remove-low-quality/preview', { target: 'D:\\v', minHeight: 'tall' }, ['value="D:\\v"', 'value="tall"']],
  ];
  for (const [address, fields, expected] of cases) {
    const res = await post(address, fields);
    assert.strictEqual(res.status, 400, address);
    const body = await res.text();
    assert.match(body, /class="alert alert-error"/, address);
    assert.match(body, /<form method="post"/, address);
    assert.doesNotMatch(body, /value="on" checked/, address);
    for (const text of expected) assert.ok(unescape(body).includes(text), `${address}: ${text}`);
  }
  assert.strictEqual(jobs.starts.length, 0);
});

test('kept forms expire, and only the newest are kept (#482)', () => {
  let now = 0;
  const forms = createKeptForms({ ttl: 100, max: 2, now: () => now });
  const a = forms.keep('/f', { x: '1' });
  assert.deepStrictEqual(forms.find('/f', a), { x: '1' });
  assert.deepStrictEqual(forms.find('/f', a), { x: '1' }, 'a reload works');
  now = 100;
  assert.strictEqual(forms.find('/f', a), null);
  const ids = ['1', '2', '3'].map((x) => forms.keep('/f', { x }));
  assert.deepStrictEqual(ids.map((id) => forms.find('/f', id)), [null, { x: '2' }, { x: '3' }]);
});
