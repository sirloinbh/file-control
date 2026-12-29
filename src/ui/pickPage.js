'use strict';

// The folder picker screen (#254). GET /pick?dir=<folder>&return=<screen to return to>&field=<input field to fill>&kept=<id of the values typed in the form>
// - If there is no dir, it shows the drives and the frequently used places (Downloads, Desktop, Documents).
// - If there is a dir, it shows that folder's subfolders as links and puts go-up and "Choose this folder".
// - On picking, it returns to the return screen and attaches field=<picked path> to the address. The screen fills that value into the input field.
// - kept goes along to the return address, so the form gets its other values back (#482, keptForms.js).
// - Protected folders (C:\Windows, Program Files, the user folder itself, AppData, .ssh, and so on) can be looked into but cannot be picked, and the reason is shown (CLAUDE.md rule 4).
// It is a screen that does not change files, so it answers with GET and does not use a token.

const { FcError, formatSize } = require('../commands');
const { html } = require('./html');
const { page, table, badge, summaryCards } = require('./layout');
const { unquotePath } = require('./protectedPath');
const { KEPT_ID } = require('./keptForms');
const { listDrives, commonPlaces, browseFolder } = require('./folders');

const PICK_PATH = '/pick';

// For the screen to return to, it accepts only paths inside this server (/organize and so on). It does not send to another site's address such as //evil.example.
const RETURN_PATH = /^\/(?!\/)[A-Za-z0-9/_-]*$/;
// The name of the input field to fill
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

// The address of the picker screen. If there is no dir, it is the first (drives) screen.
function pickUrl({ dir, returnTo, field, filter, kept }) {
  const params = new URLSearchParams();
  if (dir) params.set('dir', dir);
  if (returnTo) params.set('return', returnTo);
  if (field) params.set('field', field);
  if (filter) params.set('filter', filter);
  if (kept) params.set('kept', kept);
  const query = params.toString();
  return query ? `${PICK_PATH}?${query}` : PICK_PATH;
}

// The address to return to after picking. It attaches field=<path> to the return screen.
function chosenUrl({ returnTo, field, dir, kept }) {
  return `${returnTo}?${new URLSearchParams({ ...(kept ? { kept } : {}), [field]: dir })}`;
}

// The path input field put into the forms of other screens, with "Choose folder". If value exists, picking starts from that folder.
// - With choose (a POST address of the same form), it is a submit button, so everything typed is sent along and kept (#482).
// - Without it (a form with only this field), it is a plain link.
function pathInput({ name = 'target', label = 'Target folder', value = '', returnTo, choose }) {
  if (!FIELD_NAME.test(name)) throw new Error(`Not an input field name: ${name}`);
  if (!RETURN_PATH.test(returnTo)) throw new Error(`Not a return page address: ${returnTo}`);
  const button = choose === undefined
    ? html`<a href="${pickUrl({ dir: unquotePath(value) || undefined, returnTo, field: name })}">Choose folder</a>`
    : html`<button type="submit" formaction="${choose}" name="choose" value="${name}">Choose folder</button>`;
  return html`<p><label>${label}<br><input type="text" name="${name}" value="${value}" size="60" spellcheck="false"></label> ${button}</p>`;
}

// The longest name filter that is accepted (#356).
const MAX_FILTER = 255;

// It reads the picker values (dir, return, field, filter) from the request address. A wrong return or field is discarded (it only browses, with no pick link).
function readPickQuery(url) {
  const params = new URL(url, 'http://127.0.0.1').searchParams;
  const returnTo = params.get('return');
  const field = params.get('field');
  const valid = returnTo !== null && field !== null && RETURN_PATH.test(returnTo) && FIELD_NAME.test(field);
  const filter = (params.get('filter') ?? '').trim().slice(0, MAX_FILTER);
  const kept = params.get('kept');
  return { dir: params.get('dir') || null, returnTo: valid ? returnTo : null, field: valid ? field : null, filter, ...(valid && kept !== null && KEPT_ID.test(kept) ? { kept } : {}) };
}

// First screen: the frequently used places and the drives.
function startBody(query, { drives, places }) {
  const link = (dir) => html`<a href="${pickUrl({ ...query, dir })}">${dir}</a>`;
  return html`<h2>Common places</h2>
${table([{ label: 'Place', width: '25%' }, { label: 'Path' }], places.map((place) => [place.label, link(place.path)]), { empty: 'No places found.' })}
<h2>Drives</h2>
${table([{ label: 'Drive' }], drives.map((drive) => [link(drive)]), { empty: 'No drives found.' })}`;
}

// Folder screen: the location, go up, pick, and the subfolder list. The note about folders that are not listed and the name filter come before the list,
// so that a keyboard user does not have to pass up to 2,000 links to reach them (#487).
function folderBody(query, folder) {
  const link = (dir, text = dir) => html`<a href="${pickUrl({ ...query, dir })}">${text}</a>`;
  // Opening a subfolder clears the name filter (it belongs to the folder it was typed in); the other links keep it (#356).
  const enter = (dir, text = dir) => html`<a href="${pickUrl({ ...query, dir, filter: undefined })}">${text}</a>`;
  const up = folder.parent === null ? html`<a href="${pickUrl({ ...query, dir: undefined, filter: undefined })}">Drive list</a>` : link(folder.parent, 'Up');
  const canReturn = query.returnTo !== null;
  const choose = folder.protected !== null
    ? html`<p>${badge('warning', 'Cannot choose')} This folder cannot be chosen (reason: ${folder.protected}). Choose another folder inside it.</p>`
    : canReturn
      ? html`<p><a href="${chosenUrl({ ...query, dir: folder.path })}"><strong>Choose this folder</strong></a></p>`
      : '';
  const rows = folder.folders.map((child) => [
    child.link ? html`${enter(child.path, child.name)} <span class="muted">link -> ${child.target ?? '?'}</span>` : enter(child.path, child.name),
    child.protected === null ? (canReturn ? html`<a href="${chosenUrl({ ...query, dir: child.choosePath ?? child.path })}" aria-label="Choose ${child.name}">Choose</a>` : '') : html`${badge('warning', 'Cannot choose')} <span class="muted">${child.protected}</span>`,
  ]);
  const otherLinks = (folder.links ?? []).length === 0 ? '' : html`<h2>Links that cannot be entered</h2>
${table([{ label: 'Link', width: '40%' }, { label: 'Target' }, { label: 'Kind' }], folder.links.map((l) => [l.name, l.target ?? '?', badge(l.linkTo === 'file' ? 'skipped' : 'warning', { broken: 'Broken link', unreadable: 'Unreadable link' }[l.linkTo] ?? 'Link to a file')]), { empty: '' })}`;
  return html`<p><code>${folder.path}</code></p>
<p>${up}</p>
${choose}
${summaryCards([{ label: 'Folders', value: folder.folders.length + (folder.hiddenFolders ?? 0) }, { label: 'Files', value: folder.files }, { label: 'File size', value: formatSize(folder.size) }])}
${folder.hiddenFolders > 0 ? html`<p class="muted">Too many folders, so only the first ${folder.folders.length} are shown (${folder.hiddenFolders} more).</p>` : ''}
${filterForm(query, folder)}
${table([{ label: 'Folder', width: '60%' }, { label: 'Action' }], rows, { empty: 'No subfolders.' })}
${otherLinks}`;
}

// The name filter (#356): shown when the folder has more subfolders than are listed, and while a filter is active so it can be changed or cleared.
// It is a plain GET form that keeps dir, return, field and kept.
function filterForm(query, folder) {
  if (!(folder.hiddenFolders > 0) && query.filter === '') return '';
  return html`<form method="get" action="${PICK_PATH}">
<input type="hidden" name="dir" value="${folder.path}">${query.returnTo !== null ? html`<input type="hidden" name="return" value="${query.returnTo}"><input type="hidden" name="field" value="${query.field}">` : ''}${query.kept ? html`<input type="hidden" name="kept" value="${query.kept}">` : ''}
<p><label>Show only folders whose name contains<br><input type="text" name="filter" value="${query.filter}" size="30" maxlength="${MAX_FILTER}" spellcheck="false"></label> <button type="submit">Filter</button></p>
</form>`;
}

// The GET /pick handler. sources swaps in the drive, location, and folder reading in tests.
function pickPage(req, { available }, sources = { listDrives, commonPlaces, browseFolder }) {
  const query = readPickQuery(req.url);
  const alerts = [];
  if (query.returnTo === null) alerts.push({ kind: 'info', message: 'Browsing only. If you open this from "Choose folder" on another page, the chosen folder is filled in there.' });
  // Opening a folder is accepted only through links pressed on this screen. Links and images on other sites cannot make it open a folder (first review).
  const site = req.headers['sec-fetch-site'];
  if (query.dir !== null && (site === 'cross-site' || site === 'same-site')) {
    alerts.push({ kind: 'error', message: 'The address was opened from another site, so the folder was not opened. Choose again below.' });
    query.dir = null;
  }
  if (query.dir !== null) {
    try {
      const folder = sources.browseFolder(query.dir, { filter: query.filter });
      return { body: page({ title: 'Choose folder', available, alerts, body: folderBody(query, folder) }) };
    } catch (err) {
      if (!(err instanceof FcError)) throw err;
      alerts.push({ kind: 'error', message: err.message });
    }
  }
  return { body: page({ title: 'Choose folder', available, alerts, body: startBody(query, { drives: sources.listDrives(), places: sources.commonPlaces() }) }) };
}

// The address to add to the server
function pickRoutes(sources) {
  return new Map([[PICK_PATH, (req, context) => pickPage(req, context, sources)]]);
}

module.exports = { PICK_PATH, pickUrl, chosenUrl, pathInput, readPickQuery, pickPage, pickRoutes };
