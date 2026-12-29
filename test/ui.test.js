'use strict';

// The fctl ui server skeleton and the common screen (#251).

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { escapeHtml, html, raw } = require('../src/ui/html');
const { page, alertBox, summaryCards, badge, table, CATEGORIES } = require('../src/ui/layout');
const { parseUiArgs, startServer, createHandler, DEFAULT_PORT } = require('../src/ui/server');
const { FcError } = require('../src/commands');
const { startHandler, withUsablePort, probe, connect } = require('./uiClient');

const FCTL = path.join(__dirname, '..', 'bin', 'fctl.js');

function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// It starts node bin/fctl.js ui as a child process and waits for the address it prints.
function launch(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FCTL, 'ui', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`주소를 출력하지 않았습니다: ${out} ${err}`));
    }, 20000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const found = /fctl UI: (http:\/\/127\.0\.0\.1:\d+\/)\?launch=(\S+)/.exec(out);
      if (found) {
        clearTimeout(timer);
        resolve({ child, url: found[1], launchUrl: found[0].slice('fctl UI: '.length), output: () => out });
      }
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`일찍 끝남(${code}): ${err}`), { code, stderr: err }));
    });
  });
}

test('escapeHtml은 <, >, &, 따옴표를 바꾸고 한글·이모지 경로는 그대로 둔다 (#251)', () => {
  assert.strictEqual(escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  assert.strictEqual(escapeHtml("Tom & Jerry's"), 'Tom &amp; Jerry&#39;s');
  assert.strictEqual(escapeHtml('&amp;'), '&amp;amp;');
  assert.strictEqual(escapeHtml('C:\\영상\\한글 이모지😀\\a.mp4'), 'C:\\영상\\한글 이모지😀\\a.mp4');
  assert.strictEqual(escapeHtml(null), '');
  assert.strictEqual(escapeHtml(undefined), '');
  assert.strictEqual(escapeHtml(0), '0');
});

test('html``은 끼워 넣는 값을 이스케이프하고 html``·raw()와 그 배열은 그대로 둔다 (#251)', () => {
  const name = '"><img src=x onerror=alert(1)>';
  assert.strictEqual(html`<a title="${name}">${name}</a>`.text, '<a title="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;">&quot;&gt;&lt;img src=x onerror=alert(1)&gt;</a>');
  assert.strictEqual(html`<ul>${['<a>', '&'].map((x) => html`<li>${x}</li>`)}</ul>`.text, '<ul><li>&lt;a&gt;</li><li>&amp;</li></ul>');
  assert.strictEqual(html`${raw('<b>')}${null}${undefined}${false}${0}`.text, '<b>0');
  // Even a plain string in an array is escaped.
  assert.strictEqual(html`${['<', '>']}`.text, '&lt;&gt;');
});

test('공통 부품: 표는 경로를 이스케이프하고 빈 표에는 안내를, 배지·카드·알림은 종류별 class를 붙인다 (#251)', () => {
  const file = 'C:\\a&b\\<한글 😀>\\"x".mp4';
  const out = table([{ label: '경로', width: '70%' }, { label: '상태' }], [[file, badge('moved')], ['b', badge('skipped')], ['c', badge('failed', '실패: 잠김')]]).text;
  assert.ok(out.includes('C:\\a&amp;b\\&lt;한글 😀&gt;\\&quot;x&quot;.mp4'));
  assert.ok(!out.includes('<한글'));
  assert.ok(out.includes('<col style="width: 70%">'));
  assert.ok(out.includes('<span class="badge badge-ok">Moved</span>'));
  assert.ok(out.includes('<span class="badge badge-skip">Skipped</span>'));
  assert.ok(out.includes('<span class="badge badge-error">실패: 잠김</span>'));
  // Each cell names its column for the narrow layout, and a badge can wrap (#486).
  assert.ok(out.includes('<td data-label="상태"><span class="badge badge-ok">'));
  assert.ok(table([{ label: '"<a>' }, { label: '' }], [['x', 'y']]).text.includes('<td data-label="&quot;&lt;a&gt;">x</td><td>y</td>'));
  assert.doesNotMatch(/\.badge \{[^}]*\}/.exec(String(page({ title: 't' })))[0], /nowrap/);
  assert.ok(table([{ label: 'a' }, { label: 'b' }], []).text.includes('<td class="empty" colspan="2">No items.</td>'));
  assert.ok(summaryCards([{ label: '이동', value: 3, tone: 'ok' }, { label: '<실패>', value: 0 }]).text.includes('<div class="card card-ok"><div class="value">3</div><div class="label">이동</div></div><div class="card"><div class="value">0</div><div class="label">&lt;실패&gt;</div></div>'));
  assert.strictEqual(alertBox('error', '<잠김>').text, '<div class="alert alert-error" role="alert">&lt;잠김&gt;</div>');
  assert.strictEqual(alertBox('success', '끝').text, '<div class="alert alert-success" role="status">끝</div>');
  assert.throws(() => alertBox('<x>', 'a'));
});

test('page는 제목·알림을 이스케이프하고, 어두운 화면 CSS와 서버에 있는 분류만 링크한 메뉴를 넣는다 (#251)', () => {
  const out = page({ title: '<제목>', current: '/files', available: new Set(['/', '/files']), alerts: [{ kind: 'warning', message: 'a&b' }], body: html`<p>${'<본문>'}</p>` });
  assert.ok(out.startsWith('<!doctype html>'));
  assert.ok(out.includes('<meta charset="utf-8">') && out.includes('name="viewport"'));
  assert.ok(out.includes('<title>&lt;제목&gt; - fctl</title>') && out.includes('<h1>&lt;제목&gt;</h1>'));
  assert.ok(out.includes('<div class="alert alert-warning" role="alert">a&amp;b</div>'));
  assert.ok(out.includes('<p>&lt;본문&gt;</p>'));
  assert.ok(out.includes('@media (prefers-color-scheme: dark)') && out.includes(':root {'));
  // Inputs (size="60") must not stick out of a narrow window and cause horizontal scroll (#260).
  assert.ok(out.includes('input, textarea, select { max-width: 100%; box-sizing: border-box; }'));
  assert.ok(out.includes('<a href="/files" aria-current="page">Basic file tasks</a>'));
  for (const category of CATEGORIES.filter((c) => c.path !== '/files')) assert.ok(out.includes(`<span title="Coming soon">${category.label}</span>`), category.label);
  // The first link skips the menu (#484).
  assert.ok(out.match(/<body>\s*(<a [^>]*>[^<]*<\/a>)/)[1] === '<a class="skip" href="#main">Skip to the content</a>' && out.includes('<main id="main" tabindex="-1">'));
  // No client JS is used (#250).
  assert.ok(!/<script/i.test(out));
});

test('parseUiArgs: 기본 포트 8109, --port=0, --no-open, 잘못된 포트·모르는 인자는 거부 (#251)', () => {
  assert.strictEqual(DEFAULT_PORT, 8109);
  assert.deepStrictEqual(parseUiArgs([]), { port: 8109, open: true, help: false });
  assert.deepStrictEqual(parseUiArgs(['--port=0', '--no-open']), { port: 0, open: false, help: false });
  assert.strictEqual(parseUiArgs(['-h']).help, true);
  for (const bad of [['--port=abc'], ['--port=65536'], ['--port=-1'], ['--port='], ['--port'], ['--open'], ['C:\\']]) {
    assert.throws(() => parseUiArgs(bad), FcError, bad.join(' '));
  }
});

test('fctl ui --no-open --port=0: 127.0.0.1에서 첫 화면 200, 없는 주소 404, POST 405 (#251)', async (t) => {
  // If the OS picked a port that fetch refuses, it starts the child process once more.
  const { child, base: url, cookie } = await withUsablePort(async () => {
    const started = await launch(['--no-open', '--port=0']);
    try {
      await probe(started.url);
      return { ...started, ...(await connect(started.launchUrl)) };
    } catch (err) {
      started.child.kill();
      throw err;
    }
  }, 2);
  t.after(() => child.kill());
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}\/$/);
  const headers = { cookie };
  const home = await request(url, { headers });
  assert.strictEqual(home.status, 200);
  assert.strictEqual(home.headers['content-type'], 'text/html; charset=utf-8');
  assert.ok(home.body.includes('<h1>File Control</h1>'));
  for (const category of CATEGORIES) assert.ok(home.body.includes(category.label));
  const missing = await request(new URL('nope?<x>', url), { headers });
  assert.strictEqual(missing.status, 404);
  assert.ok(missing.body.includes('No such address: /nope?%3Cx%3E') || missing.body.includes('No such address: /nope?&lt;x&gt;'));
  assert.ok(!missing.body.includes('<x>'));
  const head = await request(url, { method: 'HEAD', headers });
  assert.strictEqual(head.status, 200);
  assert.strictEqual(head.body, '');
  const post = await request(url, { method: 'POST', headers });
  assert.strictEqual(post.status, 405);
  assert.strictEqual(post.headers.allow, 'GET, HEAD');
});

test('fctl ui는 포트를 이미 쓰고 있으면 다른 포트로 넘어가지 않고 실패한다 (#251)', async (t) => {
  const busy = http.createServer();
  await new Promise((resolve) => busy.listen(0, '127.0.0.1', resolve));
  t.after(() => busy.close());
  const { port } = busy.address();
  await assert.rejects(startServer({ port }), (err) => err instanceof FcError && err.message.includes(`Port ${port} is already used by another program`) && err.message.includes('netstat'));
  // Even when started by the command, it ends with the same guidance as exit code 1.
  await assert.rejects(launch(['--no-open', `--port=${port}`]), (err) => err.code === 1 && err.stderr.includes(`Port ${port} is already used by another program`));
});

test('화면 코드가 예외를 내면 500 화면을 보여 주고 서버는 계속 돈다 (#251)', async (t) => {
  const routes = new Map([['/files', () => { throw new Error('<boom>'); }]]);
  const { server, get } = await startHandler(routes);
  t.after(() => server.close());
  const failed = await get('/files');
  assert.strictEqual(failed.status, 500);
  assert.ok((await failed.text()).includes('Could not build the page: &lt;boom&gt;'));
  const home = await get('/');
  assert.strictEqual(home.status, 200);
  // The registered categories become links in the menu and the first screen.
  assert.ok((await home.text()).includes('<a href="/files">Basic file tasks</a>'));
});

test('fctl ui는 다른 프로그램이 같은 포트를 모든 주소(0.0.0.0)로 듣고 있어도 실패한다 (#251 1차 리뷰)', async (t) => {
  const busy = http.createServer();
  await new Promise((resolve) => busy.listen(0, '0.0.0.0', resolve));
  t.after(() => busy.close());
  const { port } = busy.address();
  await assert.rejects(startServer({ port }), (err) => err instanceof FcError && err.message.includes(`Port ${port} is already used by another program`));
});

test('처리기: async와 SafeHtml 본문을 받고, 경로마다 메서드를 정하며, 비동기 예외도 500으로 답한다 (#251 1차 리뷰)', async (t) => {
  const routes = new Map([
    ['/files', async () => ({ body: html`<p>${'<a>'}</p>` })],
    ['/organize', { GET: () => ({ body: 'get' }), POST: async () => ({ status: 201, body: 'posted' }) }],
    ['/archive', async () => { throw new Error('<later>'); }],
  ]);
  // A POST reaches the handler only with the form type and the token (#252); the helper's post sends token=tok.
  const { server, get, post } = await startHandler(routes, { token: 'tok' });
  t.after(() => server.close());
  const files = await get('/files');
  assert.deepStrictEqual([files.status, await files.text()], [200, '<p>&lt;a&gt;</p>']);
  assert.deepStrictEqual([await (await get('/organize')).text(), (await post('/organize')).status], ['get', 201]);
  const put = await get('/organize', { method: 'PUT' });
  assert.deepStrictEqual([put.status, put.headers.get('allow')], [405, 'GET, HEAD, POST']);
  const failed = await get('/archive');
  assert.strictEqual(failed.status, 500);
  assert.ok((await failed.text()).includes('Could not build the page: &lt;later&gt;'));
  assert.strictEqual((await get('/')).status, 200);
});
