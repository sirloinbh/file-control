'use strict';

// The shared sort engine (#388). It takes the files of a folder and a rule (file -> destination folder name) and makes a move plan,
// then runs the plan without overwriting. sort-by uses it with the kind and month rules; sort-photos, sort-docs and clean-downloads reuse it with their own rules.
const fs = require('node:fs');
const path = require('node:path');
const { FcError } = require('./commands');
const { grant } = require('./target');
const { moveWithoutOverwrite } = require('./safeMove');
const journal = require('./journal');
const { LEFTOVER, PROJECT_FILE, rejectRepository, rejectProjectAncestor, guardFolders, guardOf } = require('./guards');
const { FOLDER_METADATA } = require('./flatten');
const { listEntries } = require('./walk');
const { DOWNLOAD_MARKER, markerFinder } = require('./downloadMarker');
const { sidecarMoves, sidecarFinder } = require('./sidecar');
const { plural } = require('./plural');

const ext = (name) => path.extname(name).toLowerCase();
const extensions = (list) => new Set(list.split(' '));

// The extension to kind table. Folder names are the ones the user sees.
const KINDS = [
  ['Videos', extensions('.mp4 .mkv .avi .mov .wmv .flv .webm .m4v .mpg .mpeg .m2ts .mts .3gp .ogv')],
  ['Images', extensions('.jpg .jpeg .png .gif .bmp .webp .heic .heif .tif .tiff .svg .ico .raw .cr2 .nef .arw .dng .avif')],
  ['Documents', extensions('.pdf .doc .docx .xls .xlsx .csv .ppt .pptx .hwp .hwpx .txt .md .rtf .odt .ods .odp .epub')],
  ['Archives', extensions('.zip .rar .7z .tar .gz .tgz .bz2 .xz .zst .iso')],
  ['Audio', extensions('.mp3 .wav .flac .aac .ogg .m4a .wma .opus .mid')],
  ['Installers', extensions('.exe .msi .msix .appx .dmg .pkg .deb .rpm .apk')],
];
const OTHER_FOLDER = 'Other';

// Temporary files a program may still be writing. The names of download tools are in src/downloadMarker.js (#469).
const TEMP = extensions('.tmp .temp');

// Why a file is not finished yet, or null. Moving one, or moving a file away from its marker, would break the download or the program that is writing it, so they stay.
function unfinishedReason(file, findMarker) {
  const name = path.basename(file);
  if (DOWNLOAD_MARKER.test(name) || TEMP.has(ext(name))) return 'Left in place because it looks like an unfinished download.';
  const found = findMarker(file);
  if (found === null) return null;
  if (found.folder !== undefined) return `Left in place because it is inside the download tool's marker folder (${found.folder}) and may still be downloading.`;
  if (found.error !== undefined) return `Left in place because the folder could not be read to check for the download tool's marker file. (${found.error})`;
  return `Left in place because the download tool's marker file (${found.marker}) is next to it and it may still be downloading.`;
}

function kindFolder(name) {
  const e = ext(name);
  return KINDS.find(([, set]) => set.has(e))?.[0] ?? OTHER_FOLDER;
}

// YYYY-MM from the modified time, in local time (the month the user sees in Explorer).
function monthFolder(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

const RULES = {
  kind: (file) => ({ folder: kindFolder(file.name) }),
  month: (file) => ({ folder: monthFolder(file.stat.mtime) }),
};

const reasonOf = (err) => (err instanceof FcError ? err.message : `Cannot check the file. (${err.code ?? err.message})`);
const nameKey = (name) => (process.platform === 'win32' ? name.toUpperCase() : name);

// The files directly in the target, or all files below it with recursive. It reads only what it needs, so a big tree is not read for a flat sort.
function listFiles(target, recursive) {
  if (recursive) return listEntries(target);
  let dirents;
  try {
    dirents = fs.readdirSync(target, { withFileTypes: true });
  } catch (err) {
    throw new FcError(`Cannot read the folder: ${target} (${err.code})`);
  }
  return dirents.filter((dirent) => !(dirent.isDirectory() && dirent.name.toLowerCase() === '.fctl-journal')).map((dirent) => ({
    path: path.join(target, dirent.name),
    relative: dirent.name,
    type: dirent.isSymbolicLink() ? 'link' : dirent.isDirectory() ? 'dir' : 'file',
  }));
}

// A project folder keeps its files where the tools expect them, so it is not sorted.
function guardTarget(target, entries) {
  rejectRepository(target, entries);
  rejectProjectAncestor(target);
  const marker = entries.find((entry) => entry.type === 'file' && path.dirname(entry.relative) === '.' && PROJECT_FILE.test(entry.relative));
  if (marker) throw new FcError(`Not handled because the target looks like a project folder (contains ${marker.relative}). Choose a folder below it as the target: ${target}`);
}

// The subtitle and sidecar files of the videos in the list (#426): { sidecar path (lower case) -> video path }. They are not sorted by a rule of their own; they go where their video goes (or stay with it).
function ownedSidecars(entries, guarded, findSidecars) {
  const { VIDEO_EXTENSIONS } = require('./video');
  const owned = new Map();
  for (const entry of entries) {
    if (entry.type !== 'file' || !VIDEO_EXTENSIONS.has(ext(entry.relative)) || guardOf(entry.relative, guarded) !== undefined) continue;
    for (const sidecar of findSidecars(entry.path)) owned.set(sidecar.path.toLowerCase(), entry.path);
  }
  return owned;
}

// Why a sidecar stays where it is.
const withVideo = (video) => `Left with its video ${path.basename(video)}`;

// A destination folder name must be a real folder: a file with that name (or a link) is in the way.
function folderBlock(target, name) {
  const stat = fs.lstatSync(path.join(target, name), { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) return undefined;
  return `Left in place because ${name} exists and is ${stat.isSymbolicLink() ? 'a link' : 'a file'}, not a folder. Rename it and run again.`;
}

// Windows refuses a path of 260 characters or more in many programs, so a move that would make one is skipped.
const MAX_PATH = 259;

// rule(file) gets { name, path, real (the checked real path), relative, stat, video } and returns { folder } (a folder name, or 'a/b' for nested folders), { stay: reason } to leave the file where it is and report it, or { ignore: true } to leave it without a report line. A { folder, note } decision shows the note after the move in the report.
// video is given only for a sidecar of a video that the rule ignored (the photo of a Live Photo pair, #470); a sidecar of any other video goes with the video, and the rule is not asked.
// It does not touch files. Returns { target, moves, stay, ignored, skipped }; stay is the count of files already in the right folder and ignored the count of files the rule does not concern.
function planSortWith(dir, rule, { recursive = false } = {}) {
  const access = grant(dir, ['read', 'write']);
  const target = access.target;
  const entries = listFiles(target, recursive);
  guardTarget(target, entries);
  // A sidecar's move follows its video's and has `of`, the path of that video.
  const moves = [];
  const skipped = [];
  let stay = 0;
  let ignored = 0;
  const taken = new Set();
  // An .exe and a .dll directly in the target are ordinary downloads, so only the subfolders are guarded.
  const guarded = recursive ? guardFolders(target, entries) : new Map();
  const reported = new Set();
  const findSidecars = sidecarFinder();
  const owned = ownedSidecars(entries, guarded, findSidecars);
  const findMarker = markerFinder();
  // It plans one file and returns what became of it: 'moved', 'stay', 'ignored' or 'skipped'. video is the path of the video the file is a sidecar of, when the rule does not concern that video.
  const place = (entry, name, video) => {
    const unfinished = unfinishedReason(entry.path, findMarker);
    if (unfinished !== null) {
      skipped.push({ path: entry.path, reason: unfinished });
      return 'skipped';
    }
    try {
      const from = access.read(entry.path);
      const stat = fs.lstatSync(from);
      const decision = rule({ name, path: entry.path, real: from, relative: entry.relative, stat, ...(video === undefined ? {} : { video }) });
      // ignore: the rule does not concern this file (a photo rule and a text file). It is counted but not listed.
      if (decision.ignore) {
        ignored++;
        return 'ignored';
      }
      if (decision.stay !== undefined) {
        skipped.push({ path: entry.path, reason: decision.stay });
        return 'skipped';
      }
      const folders = decision.folder.split('/');
      const toRelative = path.join(...folders, name);
      // A file anywhere under its destination folder stays, so a second run does not flatten Videos/2020/a.mp4 into Videos/.
      const dirKey = nameKey(path.dirname(entry.relative));
      const destKey = nameKey(folders[0]);
      if (dirKey === destKey || dirKey.startsWith(destKey + path.sep)) {
        stay++;
        return 'stay';
      }
      const block = folderBlock(target, folders[0]);
      if (block !== undefined) {
        skipped.push({ path: entry.path, reason: block });
        return 'skipped';
      }
      if (path.join(target, toRelative).length > MAX_PATH) {
        skipped.push({ path: entry.path, reason: 'Left in place because the new path would be too long.' });
        return 'skipped';
      }
      const to = access.write(toRelative);
      if (taken.has(nameKey(toRelative)) || fs.lstatSync(to, { throwIfNoEntry: false })) {
        skipped.push({ path: entry.path, reason: `Left in place because ${path.join(...folders, name)} already exists.` });
        return 'skipped';
      }
      // The sidecars of a video move to the same folder with it. A clash on any of them leaves the whole group in place.
      const group = [{ from, to, folder: decision.folder, name, ...(decision.note === undefined ? {} : { note: decision.note }) }];
      const clash = [];
      const sidecarsToMove = sidecarMoves(from, to, findSidecars);
      const downloading = sidecarsToMove.find((move) => unfinishedReason(move.from, findMarker) !== null);
      if (downloading !== undefined) {
        skipped.push({ path: entry.path, reason: `Left in place because its sidecar file ${path.basename(downloading.from)} may still be downloading.` });
        return 'skipped';
      }
      for (const move of sidecarsToMove) {
        const sidecarName = path.basename(move.to);
        const sidecarRelative = path.join(...folders, sidecarName);
        const sidecarTo = access.write(sidecarRelative);
        if (taken.has(nameKey(sidecarRelative)) || fs.lstatSync(sidecarTo, { throwIfNoEntry: false })) clash.push(path.join(...folders, sidecarName));
        else group.push({ from: move.from, to: sidecarTo, folder: decision.folder, name: sidecarName, note: `sidecar of ${name}`, of: from });
      }
      if (clash.length > 0) {
        skipped.push({ path: entry.path, reason: `Left in place because ${clash[0]} already exists, and its sidecar files stay with it.` });
        return 'skipped';
      }
      taken.add(nameKey(toRelative));
      for (const move of group.slice(1)) taken.add(nameKey(path.join(...folders, move.name)));
      moves.push(...group);
      return 'moved';
    } catch (err) {
      skipped.push({ path: entry.path, reason: reasonOf(err) });
      return 'skipped';
    }
  };
  const sidecars = [];
  const fates = new Map();
  for (const entry of entries) {
    const guard = guardOf(entry.relative, guarded);
    if (guard !== undefined) {
      if (!reported.has(guard)) {
        reported.add(guard);
        skipped.push({ path: path.join(target, guard), reason: `Left whole because it is a ${guarded.get(guard)}.` });
      }
      continue;
    }
    const name = path.basename(entry.relative);
    if (entry.type === 'link') {
      skipped.push({ path: entry.path, reason: 'Left in place because it is a link.' });
      continue;
    }
    if (entry.type !== 'file') continue;
    // A sidecar of a video goes with its video, so it is looked at after the videos.
    if (owned.has(entry.path.toLowerCase())) {
      sidecars.push(entry);
      continue;
    }
    if (FOLDER_METADATA.test(name)) continue;
    if (LEFTOVER.test(name)) {
      skipped.push({ path: entry.path, reason: 'Left in place because it is a leftover of a failed move and must stay where the message said.' });
      continue;
    }
    fates.set(entry.path, place(entry, name));
  }
  // Every sidecar that did not go with its video is accounted for too, so no file is missing from the report (#470).
  const moving = new Set(moves.map((move) => move.from.toLowerCase()));
  for (const entry of sidecars) {
    if (moving.has(entry.path.toLowerCase())) continue;
    const video = owned.get(entry.path.toLowerCase());
    const fate = fates.get(video);
    if (fate === 'stay') stay++;
    else if (fate === 'ignored') place(entry, path.basename(entry.relative), video);
    else skipped.push({ path: entry.path, reason: `${withVideo(video)}.` });
  }
  return { target, moves, stay, ignored, skipped };
}

// It runs a plan. A clash found at run time (a file that appeared in the meantime) is skipped, and even if one file fails the rest go on.
function applySort(plan, { dryRun = false } = {}) {
  const result = { target: plan.target, dryRun, moved: [], stay: plan.stay, ignored: plan.ignored ?? 0, skipped: [...plan.skipped], failed: [] };
  if (dryRun) {
    result.moved = plan.moves.map((move) => ({ ...move }));
    return result;
  }
  const access = grant(plan.target, ['read', 'write']);
  for (const move of plan.moves) {
    const created = [];
    try {
      const from = access.read(move.from);
      const to = access.write(path.relative(plan.target, move.to));
      // Remember which folders this move creates, outermost last, so a failed move can remove them again.
      for (let dir = path.dirname(to); dir !== plan.target && !fs.existsSync(dir); dir = path.dirname(dir)) created.push(dir);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      // The move is recorded after the folders it made (outermost first), so undo moves the file back before it removes the empty folder (#427).
      // A folder is recorded only when a move happened, so a failed or skipped move leaves no step that undo cannot find.
      const moved = journal.quiet(() => moveWithoutOverwrite(from, to));
      if (moved) {
        for (const dir of [...created].reverse()) journal.record('create-dir', { path: dir });
        journal.record('move', { from, to });
        created.length = 0;
        result.moved.push({ ...move, from, to });
      } else result.skipped.push({ path: move.from, reason: `Left in place because ${path.relative(plan.target, move.to)} already exists.` });
    } catch (err) {
      result.failed.push({ path: move.from, reason: reasonOf(err) });
    }
    // Folders this move created and nothing was moved into are removed again (rmdir refuses a folder that has anything in it).
    for (const dir of created) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // It has content or is gone: leave it.
      }
    }
  }
  return result;
}

// by: 'kind' or 'month'. Returns the result of applySort plus by.
function sortBy(dir, { by, dryRun = false, recursive = false } = {}) {
  if (!Object.hasOwn(RULES, by ?? '')) throw new FcError('Choose how to sort: --by=kind or --by=month.');
  return { by, ...applySort(planSortWith(dir, RULES[by], { recursive }), { dryRun }) };
}

function formatSort(result) {
  const relative = (p) => path.relative(result.target, p) || '.';
  const prefix = result.dryRun ? '[Preview] ' : '';
  const lines = [];
  for (const item of result.moved) lines.push(`${prefix}Move: ${relative(item.from)} -> ${relative(item.to)}${item.note === undefined ? '' : ` (${item.note})`}`);
  for (const item of result.skipped) lines.push(`${prefix}Skipped: ${relative(item.path)} (${item.reason})`);
  for (const item of result.failed) lines.push(`Failed: ${relative(item.path)} (${item.reason})`);
  lines.push(`${prefix}Move ${plural(result.moved.length, 'file')}, already in place ${result.stay}, skipped ${result.skipped.length}, failed ${result.failed.length}${result.ignored > 0 ? `, not concerned ${result.ignored}` : ''}`);
  return lines.join('\n');
}

module.exports = { KINDS, OTHER_FOLDER, RULES, kindFolder, monthFolder, planSortWith, applySort, sortBy, formatSort, withVideo };
