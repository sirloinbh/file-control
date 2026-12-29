'use strict';

// The "Find and delete" screens (#259): /cleanup, with find-broken, find-duplicates, find-low-quality and remove-broken, remove-duplicates, remove-low-quality.
// - find-* change nothing. Their form (GET) posts to <path>/start, which starts a plain job; the result page shows the table (cleanupViews.js). There is no Run button.
// - remove-* are command specs for the shared preview -> run flow (flowPages.js). The preview lists what would be deleted. The Run button starts the job,
//   and the job process (checkedRun.js) adds --yes=<code> from a fresh preview, so the screen never asks the user to type a confirmation code.
//   If the folder changed after the preview, nothing is deleted and a new preview is shown. Deleted files go to the Recycle Bin, and the removal log location is shown in the result.

const { FcError } = require('../../commands');
const { html } = require('../html');
const { page, table } = require('../layout');
const { pathInput } = require('../pickPage');
const { runButton, startJobResponse } = require('../jobPages');
const { fieldValues, openingValues, chooseHandler, defaultSubmit } = require('../flowPages');
const { TARGET_FIELD: TARGET, checkedTarget } = require('../targetField');
const { CLEANUP_VIEWS } = require('./cleanupViews');

const AREA = '/cleanup';

const MIN_HEIGHT = { name: 'minHeight', label: 'Low quality below this short side, in pixels (blank: 360)', kind: 'text' };
const MIN_BITRATE = { name: 'minBitrate', label: 'Low quality below this bitrate, in kbps (blank: not checked)', kind: 'text' };

const FIND_FIELDS = [
  { name: 'larger', label: 'Larger than (such as 500KB, 1MB, 1GB)', kind: 'text', option: 'larger' },
  { name: 'smaller', label: 'Smaller than (such as 10MB)', kind: 'text', option: 'smaller' },
  { name: 'older', label: 'Last changed more than this long ago (such as 30d, 4w, 6m)', kind: 'text', option: 'older' },
  { name: 'newer', label: 'Last changed within this time (such as 7d)', kind: 'text', option: 'newer' },
  { name: 'ext', label: 'Extensions (such as mp4,mkv)', kind: 'text', option: 'ext' },
  { name: 'name', label: 'File name pattern (* and ?, such as *.part)', kind: 'text', option: 'name' },
  { name: 'sort', label: 'Sort by (size, date, or blank for path order)', kind: 'text', option: 'sort' },
];

const COMMANDS = [
  { command: 'find-broken', title: 'Find broken files', detail: 'Lists broken and suspect files. Changes nothing.', fields: [TARGET], find: true },
  { command: 'find-duplicates', title: 'Find duplicate videos', detail: 'Groups videos with the same name, product number or length. Changes nothing.', fields: [TARGET], find: true },
  { command: 'find-low-quality', title: 'Find low-quality videos', detail: 'Lists videos below the resolution or bitrate limit. Changes nothing.', fields: [TARGET, MIN_HEIGHT, MIN_BITRATE], find: true },
  { command: 'find', title: 'Search files by size, date, extension and name', detail: 'Lists the files that match every condition you fill in, with a total. Changes nothing.', fields: [TARGET, ...FIND_FIELDS], find: true },
  { command: 'remove-broken', title: 'Delete broken files', detail: 'Shows the files to delete first, then sends them to the Recycle Bin and writes a removal log.', fields: [TARGET] },
  { command: 'remove-duplicates', title: 'Delete duplicate videos', detail: 'Shows what is kept and what is deleted first, then sends the extra copies to the Recycle Bin and writes a removal log.', fields: [TARGET] },
  { command: 'remove-low-quality', title: 'Delete low-quality videos', detail: 'Shows the files to delete first, then sends them to the Recycle Bin and writes a removal log.', fields: [TARGET, MIN_HEIGHT, MIN_BITRATE] },
].map((entry) => ({ ...entry, path: `${AREA}/${entry.command}` }));

// A whole number from the form, or nothing when blank. A bad value is refused here with the reason, before any job starts.
function limitOption(values, field, option) {
  const text = values[field.name].trim();
  if (text === '') return [];
  if (!/^\d{1,9}$/.test(text)) throw new FcError(`Enter a whole number for "${field.label}".`);
  return [`--${option}=${text}`];
}

function toArgv(command, fields) {
  return (values) => {
    const target = checkedTarget(values.target);
    const argv = [command];
    // Search conditions are passed on as text; src/find.js checks the values and refuses a bad one with the reason.
    for (const field of fields) {
      const text = field.option === undefined ? '' : values[field.name].trim();
      if (text !== '') argv.push(`--${field.option}=${text}`);
    }
    if (fields.includes(MIN_HEIGHT)) argv.push(...limitOption(values, MIN_HEIGHT, 'min-height'), ...limitOption(values, MIN_BITRATE, 'min-bitrate'));
    // A literal -- keeps the target from ever being read as an option.
    argv.push('--', target);
    return argv;
  };
}

const specs = COMMANDS.filter((entry) => !entry.find).map((entry) => ({
  command: entry.command,
  path: entry.path,
  title: entry.title,
  fields: entry.fields,
  toArgv: toArgv(entry.command, entry.fields),
  doneLabel: 'Sent to Recycle Bin',
  runLabel: 'Send to the Recycle Bin',
}));

const views = { ...CLEANUP_VIEWS };

function fieldRow(entry, field, value) {
  if (field.kind === 'path') return pathInput({ name: field.name, label: field.label, value, returnTo: entry.path, choose: `${entry.path}/choose` });
  return html`<p><label>${field.label}<br><input type="text" name="${field.name}" value="${value}" size="12" spellcheck="false"${field.option === undefined ? ' inputmode="numeric"' : ''}></label></p>`;
}

function findBody(jobs, entry, { available, tokenField }, { values, alerts }) {
  return page({
    title: entry.title,
    available,
    current: AREA,
    alerts,
    body: html`<p>${entry.detail}</p>
<form method="post" action="${entry.path}/start">
${tokenField}${defaultSubmit(jobs, entry)}${entry.fields.map((field) => fieldRow(entry, field, values[field.name]))}
${runButton(jobs, 'Find')}
</form>`,
  });
}

const findForm = (jobs, entry, req, context) => ({ body: findBody(jobs, entry, context, openingValues(entry, req)) });

// A refused request: the reason and the form with what was typed (#482). Nothing was started.
const refuseFind = (jobs, entry) => (message, context, values) => ({ status: 400, body: findBody(jobs, entry, context, { values, alerts: [{ kind: 'error', message }] }) });

function findStart(jobs, entry) {
  const build = toArgv(entry.command, entry.fields);
  const refuse = refuseFind(jobs, entry);
  return (req, context) => {
    const values = fieldValues(entry, context.form);
    let argv;
    try {
      argv = build(values);
    } catch (err) {
      if (!(err instanceof FcError)) throw err;
      return refuse(err.message, context, values);
    }
    return startJobResponse(jobs, argv, { available: context.available });
  };
}

function landing(available) {
  const rows = COMMANDS.map((entry) => [html`<a href="${AREA}/${entry.command}"><code>${entry.command}</code></a>`, entry.title, entry.detail]);
  return {
    body: page({
      title: 'Find and delete',
      available,
      current: AREA,
      body: html`<p>The find screens only list files. The delete screens show a preview first, and deleted files go to the Recycle Bin with a removal log.</p>
${table([{ label: 'Command', width: '25%' }, { label: 'Screen', width: '25%' }, { label: 'What it does' }], rows)}`,
    }),
  };
}

// The routes of this area. The remove-* form, preview and run routes come from flowRoutes(specs) in server.js, so only the landing page and the find-* screens are here.
function routes(jobs) {
  const map = new Map([[AREA, (req, { available }) => landing(available)]]);
  for (const entry of COMMANDS.filter((item) => item.find)) {
    map.set(entry.path, (req, context) => findForm(jobs, entry, req, context));
    map.set(`${entry.path}/start`, { POST: findStart(jobs, entry) });
    map.set(`${entry.path}/choose`, { POST: chooseHandler(entry, refuseFind(jobs, entry)) });
  }
  return map;
}

module.exports = { specs, views, routes };
