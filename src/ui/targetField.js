'use strict';

// The target folder field that the /organize and /cleanup screens share (#457): the form field, the check of what was typed, and the line that shows the chosen folder.

const path = require('node:path');
const { FcError } = require('../commands');
const { html } = require('./html');
const { refuseProtected, trailingDotOrSpacePart, isFullPath } = require('./protectedPath');

const TARGET_FIELD = { name: 'target', label: 'Target folder', kind: 'path' };

// The target folder (#329): a full local path that is not in a protected place, with no dash at the start (it would be read as an option).
// The server's own current folder means nothing in a browser, so a relative path such as . is refused, as on the file screens.
function checkedTarget(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') throw new FcError('Enter a target folder.');
  if (/[\0\r\n]/.test(text)) throw new FcError(`The target folder cannot contain a line break: ${JSON.stringify(text)}`);
  if (/^[-–—]/.test(text)) throw new FcError(`The target folder cannot start with a dash: ${text}`);
  if (!isFullPath(text)) throw new FcError(`The target folder must be a full path such as C:\\Users\\you\\Downloads: ${text}`);
  if (process.platform === 'win32' && /^[\\/]{2}/.test(text) && !/^\\\\\?\\[A-Za-z]:/.test(text)) throw new FcError(`Network and device paths are not used: ${text}`);
  const full = path.resolve(text);
  const bad = trailingDotOrSpacePart(full);
  if (bad !== undefined) throw new FcError(`The target folder has a name that ends with a dot or space (${bad}): ${full}`);
  return refuseProtected(full, 'The target folder');
}

// The folder a preview or a result is about, as a full path.
function targetLine(result) {
  return html`<p>Target: <code>${result.target}</code></p>`;
}

module.exports = { TARGET_FIELD, checkedTarget, targetLine };
