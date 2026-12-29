'use strict';

// What was typed in a form, kept on the server while the person is in the folder picker (#482). There is no client JS, so the address carries a short-lived id, not the values.
// The values stay in memory only. They are dropped after TTL_MS, and only the newest MAX_FORMS forms are kept (a form is at most 64 KB, see security.js).

const crypto = require('node:crypto');

const TTL_MS = 30 * 60 * 1000;
const MAX_FORMS = 50;
const KEPT_ID = /^[A-Za-z0-9_-]{22}$/;

function createKeptForms({ ttl = TTL_MS, max = MAX_FORMS, now = Date.now } = {}) {
  const forms = new Map();
  const dropOld = () => {
    // The oldest is first, so it stops at the first one that is still valid.
    for (const [id, form] of forms) {
      if (forms.size <= max && now() - form.at < ttl) return;
      forms.delete(id);
    }
  };
  return {
    // owner is the address of the form, so the values cannot come back in another form.
    keep(owner, values) {
      const id = crypto.randomBytes(16).toString('base64url');
      forms.set(id, { owner, values: { ...values }, at: now() });
      dropOld();
      return id;
    },
    // The values, or null if they are gone. They are not used up, so reloading the page works.
    find(owner, id) {
      dropOld();
      const form = forms.get(id);
      return form !== undefined && form.owner === owner ? { ...form.values } : null;
    },
  };
}

// One store for the server process.
const keptForms = createKeptForms();

module.exports = { createKeptForms, keptForms, KEPT_ID, TTL_MS, MAX_FORMS };
