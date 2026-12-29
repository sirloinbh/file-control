'use strict';

// The shared preview -> run screens (#255). Each file-changing command has a spec; this file builds the form, the preview request and the run request from it.
// - The form has only a Preview button. Dangerous options (force, permanent) are unchecked by default.
// - Preview starts a job with mode 'preview'. The preview result page (jobPages.js) carries the Run form with the fingerprint.
// - Run is checked first (checkRunRequest), then started with mode 'run' and expect = the fingerprint. The child process re-checks the folder.
// - A refused request and a trip to the folder picker both come back to the form with what was typed (#482). Dangerous options come back unchecked.
// - The server never trusts an argv from the form: spec.toArgv rebuilds it from the named fields only.
//
// spec: { command, path, title, fields: [{ name, label, kind: 'text' | 'path' | 'lines' | 'textarea' | 'checkbox', rows? }], toArgv(values) -> string[], doneLabel?, toItems?(outcome), runLabel? }
// A checkbox field that is a dangerous option must be named 'force' or 'permanent' (its confirmation field is confirm-<name>).

const { FcError } = require('../commands');
const { html } = require('./html');
const { page } = require('./layout');
const { pathInput, pickUrl } = require('./pickPage');
const { unquotePath } = require('./protectedPath');
const { keptForms } = require('./keptForms');
const { checkRunRequest, dangerOptionsOf, isOn, DANGEROUS_OPTIONS } = require('./flow');
const { runButton, startJobResponse } = require('./jobPages');

// Only the values of the fields the spec names. Anything else in the form is dropped here.
function fieldValues(spec, source) {
  const values = {};
  for (const field of spec.fields) {
    const value = source.get ? source.get(field.name) : source[field.name];
    if (field.kind === 'checkbox') values[field.name] = isOn(value) ? 'on' : '';
    else values[field.name] = typeof value === 'string' ? value : '';
  }
  return values;
}

// The values for a form that is shown again. Overwrite and permanent delete are never turned on for the person: they come back unchecked, with a notice.
function safeValues(values) {
  const dropped = Object.keys(DANGEROUS_OPTIONS).filter((name) => isOn(values[name]));
  return {
    values: { ...values, ...Object.fromEntries(dropped.map((name) => [name, ''])) },
    alerts: dropped.length === 0 ? [] : [{ kind: 'info', message: `Turned off again, so tick it if you still want it: ${dropped.map((name) => DANGEROUS_OPTIONS[name].label).join(', ')}.` }],
  };
}

// The values a form opens with: those kept while the person was in the folder picker (?kept=<id>), then those in the address (the picked folder).
// A checkbox is never turned on by the address.
function openingValues(spec, req) {
  const params = new URL(req.url, 'http://127.0.0.1').searchParams;
  const id = params.get('kept');
  const kept = id === null ? null : keptForms.find(spec.path, id);
  const { values, alerts } = safeValues(kept ?? {});
  for (const field of spec.fields) {
    if (field.kind !== 'checkbox' && params.has(field.name)) values[field.name] = params.get(field.name);
  }
  if (id !== null && kept === null) alerts.push({ kind: 'warning', message: 'The other values you typed are no longer kept. Fill them in again.' });
  return { values: fieldValues(spec, values), alerts };
}

const hasFolderField = (spec) => spec.fields.some((field) => field.kind === 'path');

// The folder picker is opened with a path only up to this length, because it goes into the address.
const MAX_PICK_DIR = 2000;

// POST <form>/choose: "Choose folder". It keeps what was typed and opens the picker. The button says which field the folder is for.
// refuse(message, context, values) shows the form again.
function chooseHandler(spec, refuse) {
  return (req, context) => {
    const name = context.form.get('choose');
    const values = fieldValues(spec, context.form);
    if (!spec.fields.some((field) => field.kind === 'path' && field.name === name)) return refuse('This form has no such folder field.', context, values);
    const typed = unquotePath(values[name]);
    const kept = keptForms.keep(spec.path, values);
    return { status: 303, headers: { Location: pickUrl({ dir: typed.length <= MAX_PICK_DIR ? typed : undefined, returnTo: spec.path, field: name, kept }) }, body: '' };
  };
}

// Pressing Enter in a text field uses the first submit button of the form. Without this one that would be "Choose folder".
function defaultSubmit(jobs, spec) {
  if (!hasFolderField(spec)) return '';
  return html`<button type="submit" class="default-submit" tabindex="-1" aria-hidden="true"${jobs.running() ? html` disabled` : ''}>Enter</button>`;
}

function fieldRow(spec, field, value) {
  if (field.kind === 'path') return pathInput({ name: field.name, label: field.label, value, returnTo: spec.path, choose: `${spec.path}/choose` });
  if (field.kind === 'lines') return html`<p><label>${field.label}<br><textarea name="${field.name}" rows="5" cols="60" spellcheck="false">${value}</textarea></label></p>`;
  if (field.kind === 'checkbox') return html`<p><label><input type="checkbox" name="${field.name}" value="on"${isOn(value) ? ' checked' : ''}> ${field.label}</label></p>`;
  if (field.kind === 'textarea') return html`<p><label>${field.label}<br><textarea name="${field.name}" rows="${field.rows ?? 5}" cols="60" spellcheck="false">
${value}</textarea></label></p>`;
  return html`<p><label>${field.label}<br><input type="text" name="${field.name}" value="${value}" size="60" spellcheck="false"></label></p>`;
}

function formBody(jobs, spec, { available, tokenField, values, alerts }) {
  return page({
    title: spec.title,
    available,
    alerts,
    body: html`<form method="post" action="${spec.path}/preview">
${tokenField}${defaultSubmit(jobs, spec)}${spec.fields.map((field) => fieldRow(spec, field, values[field.name]))}
${runButton(jobs, 'Preview')}
</form>`,
  });
}

function formPage(jobs, spec, req, { available, tokenField }) {
  return { body: formBody(jobs, spec, { available, tokenField, ...openingValues(spec, req) }) };
}

// A refused request: the reason and the form with what was typed (400). Nothing was started.
function rejectPage(jobs, spec, message, { available, tokenField }, typed) {
  const { values, alerts } = safeValues(typed);
  return { status: 400, body: formBody(jobs, spec, { available, tokenField, values, alerts: [{ kind: 'error', message }, ...alerts] }) };
}

// Builds the argv from the named fields. A bad value shows the reason (400) and starts nothing.
function buildArgv(spec, values) {
  try {
    return { argv: spec.toArgv(values) };
  } catch (err) {
    if (!(err instanceof FcError)) throw err;
    return { error: err.message };
  }
}

function previewHandler(jobs, spec) {
  return (req, context) => {
    const { available, form } = context;
    const values = fieldValues(spec, form);
    const built = buildArgv(spec, values);
    if (built.error) return rejectPage(jobs, spec, built.error, context, values);
    return startJobResponse(jobs, built.argv, { available, start: { mode: 'preview' }, form: values });
  };
}

function runHandler(jobs, spec) {
  return (req, context) => {
    const { available, form } = context;
    const plain = Object.fromEntries([...form.keys()].map((key) => [key, form.get(key)]));
    const values = fieldValues(spec, form);
    const built = buildArgv(spec, values);
    if (built.error) return rejectPage(jobs, spec, built.error, context, values);
    // The overwrite and permanent-delete confirmations follow the argv that will run, not the form field names.
    const checked = checkRunRequest({ ...plain, ...dangerOptionsOf(built.argv) });
    if (checked.action === 'reject') return rejectPage(jobs, spec, checked.reason, context, values);
    return startJobResponse(jobs, built.argv, { available, start: { mode: 'run', expect: plain.fingerprint }, form: values });
  };
}

// The routes of the specs: GET spec.path, POST spec.path/preview, POST spec.path/run, and POST spec.path/choose if there is a folder field.
function flowRoutes(jobs, specs) {
  const routes = new Map();
  for (const spec of specs) {
    routes.set(spec.path, (req, context) => formPage(jobs, spec, req, context));
    routes.set(`${spec.path}/preview`, { POST: previewHandler(jobs, spec) });
    routes.set(`${spec.path}/run`, { POST: runHandler(jobs, spec) });
    if (hasFolderField(spec)) routes.set(`${spec.path}/choose`, { POST: chooseHandler(spec, (message, context, values) => rejectPage(jobs, spec, message, context, values)) });
  }
  return routes;
}

module.exports = { flowRoutes, fieldValues, openingValues, chooseHandler, defaultSubmit };
