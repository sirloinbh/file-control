'use strict';

// The "arguments -> function call -> result object" part of each command. The CLI (bin/fctl.js) and the UI worker process (src/ui/worker.js) share it (#253).
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./commands');
const { plural } = require('./plural');
const { flatten, formatFlatten } = require('./flatten');
const { addProductNumbers, formatProductNumbers } = require('./productName');
const { extractArchives, formatExtractions } = require('./extract');
const { collapse, formatCollapse } = require('./collapse');
const { normalizeFiles, formatNormalize } = require('./normalizeFiles');
const { renamePattern, formatRenamePattern } = require('./renamePattern');
const { findBroken, formatBroken } = require('./broken');
const { removeBroken, formatRemoveBroken } = require('./removeBroken');
const { findDuplicateNames, formatDuplicateNames } = require('./duplicates');
const { removeDuplicates, formatRemoveDuplicates } = require('./removeDuplicates');
const { findLowQuality, formatLowQuality } = require('./lowQuality');
const { removeLowQuality, formatRemoveLowQuality } = require('./removeLowQuality');
const { undo, listRuns, formatRuns, formatUndo } = require('./undo');
const { findFiles, formatFind } = require('./find');
const { folderSizes, formatDu } = require('./du');
const { runRecipe, formatRecipe } = require('./recipe');
const { findSameContent, formatSameContent, removeSameContent, formatRemoveSameContent } = require('./sameContent');
const { sortBy, formatSort } = require('./sort');
const { findJunk, formatJunk, removeJunk, formatRemoveJunk } = require('./junk');
const { downloadsFolder, cleanDownloads, formatClean } = require('./cleanDownloads');
const { sortDocs } = require('./sortDocs');
const { sortPhotos } = require('./sortPhotos');

const { COMMANDS, VALUE_FLAGS, SWITCHES, FIND_FLAGS, DU_FLAGS, misplacedFlagMessage } = require('./commandTable');
const journal = require('./journal');

const KNOWN_FLAGS = new Set([...VALUE_FLAGS, ...SWITCHES]);

function parse(argv) {
  const flags = new Set();
  const args = [];
  let confirm;
  const values = new Map();
  const end = argv.indexOf('--');
  const options = end === -1 ? argv : argv.slice(0, end);
  for (const arg of options) {
    if (arg === '-h' || arg === '--help') flags.add('help');
    else if (arg.startsWith('--yes=')) {
      flags.add('yes');
      confirm = arg.slice('--yes='.length);
    }
    else if (arg.startsWith('--') && VALUE_FLAGS.has(arg.slice(2).split('=')[0])) {
      const [name, ...rest] = arg.slice(2).split('=');
      flags.add(name);
      if (rest.length === 0) throw new fc.FcError(`Attach a value to --${name}, like --${name}=VALUE.`);
      values.set(name, rest.join('='));
    }
    else if (arg.startsWith('--')) flags.add(arg.slice(2));
    else args.push(arg);
  }
  // The typo check looks only at the arguments before --. It is passed without the command name.
  const unchecked = args.slice(1);
  if (end !== -1) args.push(...argv.slice(end + 1));
  return { command: args.shift(), args, flags, unchecked, confirm, values };
}

// If --dry-run is mistyped, it is ignored and the command really runs, so an unknown option is refused before doing anything.
// The content of write and append may start with -, as in '- item', so only the file path is looked at.
function rejectUnknownOptions(command, args, flags) {
  const unknownFlag = [...flags].find((flag) => !KNOWN_FLAGS.has(flag));
  if (unknownFlag !== undefined) throw new fc.FcError(`Unknown option: --${unknownFlag}`);
  const names = command === 'write' || command === 'append' ? args.slice(0, 1) : args;
  // The en dash and the em dash are often a typo where -- was auto-converted, so they are refused too.
  const dashed = names.find((arg) => /^[-–—]/.test(arg));
  if (dashed !== undefined) throw new fc.FcError(`Unknown option: ${dashed} (write names that start with - as ./${dashed} or after --)`);
}

// An option that a command does not use is refused instead of silently ignored: the rules are in the command table (#314, #362).
// The whole-target commands refuse --force and --permanent in checkWholeTarget.
function rejectMisplacedFlags(command, flags) {
  const message = misplacedFlagMessage(command, flags);
  if (message !== undefined) throw new fc.FcError(message);
}

function need(args, count, usage) {
  if (args.length < count) throw new fc.FcError(`Usage: fctl ${usage}`);
}

// The common check of commands that change a whole target.
function checkWholeTarget(command, args, flags) {
  need(args, 1, `${command} <target>`);
  // It changes a whole folder tree, and `fctl undo` cannot reverse every step. It refuses leftover arguments, so that only the front part of a path with unquoted spaces is taken and a wider folder is not handled.
  if (args.length > 1) throw new fc.FcError(`Only one target is accepted. Wrap paths that contain spaces in quotes: ${args.join(' ')}`);
  // C: means not the drive root but the current folder of that drive, so a folder different from the intended one could be handled.
  if (/^[A-Za-z]:(?![\\/])/.test(args[0])) throw new fc.FcError(`Write a path after the drive letter: ${args[0]}`);
  if (flags.has('force') || flags.has('permanent')) throw new fc.FcError(`${command} never overwrites or permanently deletes, so --force and --permanent cannot be used.`);
}

// Archives are made and extracted in src/archive.js, which does not know about the journal, so the command records the one "created" step after it succeeded.
// It also records after a failure when the output exists now but did not before, because tar may have written part of it. existed:true means it was there before.
function journaled(dryRun, output, source, action) {
  if (dryRun) return action();
  const existed = Boolean(fs.lstatSync(output, { throwIfNoEntry: false }));
  try {
    const result = action();
    journal.record('create', { path: output, source, existed });
    return result;
  } catch (err) {
    if (!existed && fs.lstatSync(output, { throwIfNoEntry: false })) journal.record('create', { path: output, source, existed, partial: true });
    throw err;
  }
}

function defaultReadStdin() {
  return require('node:fs').readFileSync(0, 'utf8');
}

function formatList(entries) {
  return entries
    .map((e) => {
      // A link keeps the 5-character tag column: [lnk], then the target. A link to a folder says (folder), a link to a file says (file), and a missing target says (broken) (#267).
      if (e.type === 'link') return `[lnk]  ${''.padStart(8)}  ${e.name} -> ${e.target ?? '?'} (${e.linkTo === 'dir' ? 'folder' : e.linkTo})`;
      return `${e.type === 'dir' ? '[dir]' : '     '}  ${(e.size === null ? '' : fc.formatSize(e.size)).padStart(8)}  ${e.name}`;
    })
    .join('\n');
}

// The nearest folder that exists at or above p (a file counts as its folder).
function existingFolder(p) {
  let here = path.resolve(p);
  for (;;) {
    const stat = fs.statSync(here, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return here;
    const up = path.dirname(here);
    if (up === here) return here;
    here = up;
  }
}

// The deepest folder that holds all the given folders, or undefined when there is none (other drives) or it is only a drive root.
function commonFolder(folders) {
  const split = folders.map((folder) => path.resolve(folder).split(path.sep));
  let common = split[0];
  for (const parts of split.slice(1)) {
    let i = 0;
    while (i < common.length && i < parts.length && common[i].toLowerCase() === parts[i].toLowerCase()) i += 1;
    common = common.slice(0, i);
  }
  if (common.length === 0 || common[0] === '') return undefined;
  const folder = common.join(path.sep);
  return /^[A-Za-z]:$/.test(folder) || folder === '' ? undefined : folder;
}

// The real Downloads folder, or undefined when there is none; clean-downloads then looks again and says why.
function foundDownloads() {
  try {
    return downloadsFolder();
  } catch {
    return undefined;
  }
}

// The folder whose .fctl-journal keeps the journal of a command (#415): the target of a whole-target command (for clean-downloads without a folder, the Downloads folder it finds, #458); the folder of the item for rename, mkdir, write, append and the output of zip and unzip;
// the destination folder for mv and cp (the one place every source ends up); the common folder of the paths for rm (the folder of the first path if they share none).
// A command that cannot be undone with a journal anyway (read-only commands) gets the current folder, and writes nothing there.
function journalBase({ command, args, values, flags }) {
  const first = args[0];
  const info = COMMANDS.find((entry) => entry.name === command);
  if (command === 'undo') return values.get('target');
  if (command === 'clean-downloads' && first === undefined && !flags.has('help')) return foundDownloads();
  if (first === undefined) return undefined;
  if (command === 'run') return args[1] === undefined ? undefined : existingFolder(args[1]);
  if (info?.kind === 'whole') return existingFolder(first);
  switch (command) {
    case 'rename':
    case 'mkdir':
    case 'write':
    case 'append':
    case 'zip':
      return existingFolder(path.dirname(path.resolve(first)));
    case 'unzip':
      return existingFolder(path.dirname(path.resolve(args[1] || path.join(path.dirname(first), path.parse(first).name))));
    case 'mv':
    case 'cp': {
      const dest = path.resolve(args[args.length - 1]);
      return fs.statSync(dest, { throwIfNoEntry: false })?.isDirectory() ? dest : existingFolder(path.dirname(dest));
    }
    case 'rm': {
      const folders = args.map((p) => existingFolder(path.dirname(path.resolve(p))));
      return commonFolder(folders) ?? folders[0];
    }
    default:
      return undefined;
  }
}

// What the journal header says about a run. Options may come before the command, so it is taken from the parsed arguments, not from argv[0] (#459).
function journalEntry(argv) {
  let parsed;
  try {
    parsed = parse(argv);
  } catch {
    // The command refuses these arguments before it changes anything, so no journal is written.
    return { command: '', args: [] };
  }
  const { command = '', args } = parsed;
  const at = argv.indexOf(command);
  return {
    command,
    args: at === -1 ? argv : [...argv.slice(0, at), ...argv.slice(at + 1)],
    // The content of write and append can be large or secret, so the journal keeps only the file path.
    redacted: command === 'write' || command === 'append' ? args.slice(0, 1) : undefined,
    base: journalBase(parsed),
  };
}

const journalWarning = ({ error }) => `\nWarning: could not write the change journal (${error}).`;

// It runs argv and returns the result.
// - If help is wanted, { help: true }.
// - Otherwise { command, result, report, failure }. result is the value the function returned as is, report is the text the CLI prints,
//   and failure is the FcError for when part failed and the CLI must end as a failure (exit code 1) (if err.output exists, the report to print on standard output).
// An argument error or an exception during the run is thrown as is. An unknown command is an FcError whose err.unknownCommand is true.
// If progress(line) is given, long-running commands (flatten, remove-broken, find-broken, find-duplicates) pass on what they did, one line at a time, even before they finish (#67, #99, #326).
// readStdin() is called when write and append have no content.
function execute(argv, options = {}) {
  const { command, args, redacted, base } = journalEntry(argv);
  const run = journal.begin(command, args, { redacted, base });
  let outcome;
  try {
    outcome = executeCommand(argv, { ...options, base });
  } catch (err) {
    // What was changed before the error has no complete record then, so the error says so too (#472).
    const written = journal.finish(run, err);
    if (written?.error && err instanceof fc.FcError) err.message += journalWarning(written);
    throw err;
  }
  const written = journal.finish(run, outcome.failure);
  // The journal is a record, not the work, so a journal that could not be written is reported but does not turn a finished run into a failure.
  if (written?.error) {
    if (typeof outcome.report === 'string') outcome.report += journalWarning(written);
    // The CLI prints the output of a failure, not the report.
    if (outcome.failure?.output !== undefined) outcome.failure.output += journalWarning(written);
    else if (outcome.failure) outcome.failure.message += journalWarning(written);
  }
  return outcome;
}

// The short failure message of flatten: files that could not be moved, and emptied folders that could not be removed.
function flattenFailure({ failed, keptFolders }) {
  const parts = [failed.length > 0 && `${plural(failed.length, 'file')} could not be moved`, keptFolders.length > 0 && `${plural(keptFolders.length, 'empty folder')} could not be removed`].filter(Boolean);
  return parts.length === 0 ? undefined : `${parts.join(', and ')}. See the report.`;
}

// The short failure message of run: the step that failed and why.
function recipeFailure({ steps, failed }) {
  if (!failed) return undefined;
  const at = steps.findIndex((step) => step.status === 'failed');
  return `Step ${at + 1} of ${steps.length} (${steps[at].command}) failed: ${steps[at].error}`;
}

function executeCommand(argv, { progress, readStdin = defaultReadStdin, base }) {
  const { command, args, flags, unchecked, confirm, values } = parse(argv);
  const force = flags.has('force');
  const dryRun = flags.has('dry-run');
  // rename, mv and rm take the subtitle and sidecar files of a video along unless --no-sidecars is given (#399).
  const sidecars = !flags.has('no-sidecars');

  rejectUnknownOptions(command, unchecked, flags);
  if (!command || flags.has('help')) return { help: true };
  // --remove-archives deletes the originals, so it and the other options are refused on commands that do not use them.
  rejectMisplacedFlags(command, flags);

  // The dry run of write, rename, mv, cp, zip and unzip sets info.overwrites when it would overwrite or replace something, so a screen reads the flag, not the words of the report (#361).
  const info = { overwrites: false };
  const done = (result, report = result, failure = undefined) => ({ command, result, report, failure, ...(info.overwrites ? { overwrites: true } : {}) });
  // If part fails, it ends as a failure with a short message, and output keeps the report, so the CLI prints what was done on standard output (#472).
  const failWith = (message, result, report) => done(result, report, message === undefined ? undefined : Object.assign(new fc.FcError(message), { output: report }));
  const failCount = (count, what) => (count > 0 ? `${plural(count, what)} could not be processed. See the report.` : undefined);

  switch (command) {
    case 'ls': {
      const entries = fc.list(args[0]);
      return done(entries, formatList(entries));
    }
    case 'mkdir':
      need(args, 1, 'mkdir <folder>');
      return done(fc.makeDir(args[0], { dryRun }));
    case 'write':
    case 'append':
      need(args, 1, `${command} <file> [content]`);
      // In a preview, no content is written, so it does not wait for standard input.
      return done(fc.writeFile(args[0], args.length > 1 ? args.slice(1).join(' ') : dryRun ? '' : readStdin(), {
        append: command === 'append',
        force,
        dryRun,
        info,
      }));
    case 'cat':
      need(args, 1, 'cat <file>');
      return done(fc.readFile(args[0]));
    case 'rename':
      need(args, 2, 'rename <path> <new-name>');
      return done(fc.rename(args[0], args[1], { force, dryRun, permanent: flags.has('permanent'), info, sidecars }));
    case 'mv': {
      need(args, 2, 'mv <source...> <dest>');
      const lines = fc.move(args.slice(0, -1), args[args.length - 1], { force, dryRun, permanent: flags.has('permanent'), info, sidecars, onProgress: progress });
      return done(lines, lines.join('\n'));
    }
    case 'cp': {
      need(args, 2, 'cp <source...> <dest>');
      const lines = fc.copy(args.slice(0, -1), args[args.length - 1], { force, dryRun, info, onProgress: progress });
      return done(lines, lines.join('\n'));
    }
    case 'rm': {
      need(args, 1, 'rm <path...>');
      const lines = fc.remove(args, { permanent: flags.has('permanent'), dryRun, permanentHint: true, sidecars, onProgress: progress });
      return done(lines, lines.join('\n'));
    }
    case 'unzip':
      need(args, 1, 'unzip <archive> [folder]');
      return done(journaled(dryRun, args[1] || path.join(path.dirname(args[0]), path.parse(args[0]).name), args[0], () => fc.unzip(args[0], args[1], { dryRun, force, info })));
    case 'zip':
      need(args, 2, 'zip <archive> <source...>');
      return done(journaled(dryRun, args[0], args.slice(1).join(', '), () => fc.zip(args[0], args.slice(1), { force, dryRun, info })));
    case 'flatten': {
      checkWholeTarget(command, args, flags);
      const result = flatten(args[0], { dryRun, onProgress: progress });
      return failWith(flattenFailure(result), result, formatFlatten(result));
    }
    case 'product-number': {
      checkWholeTarget(command, args, flags);
      const result = addProductNumbers(args[0], { dryRun });
      // Files not found are enough as a report. It ends as a failure only when there is a failed file.
      return failWith(failCount(result.failed.length, 'file'), result, formatProductNumbers(result));
    }
    case 'normalize': {
      checkWholeTarget(command, args, flags);
      const result = normalizeFiles(args[0], { dryRun, includeLowercase: flags.has('include-lowercase') });
      // Overlapping or skipped items are enough as a report. It ends as a failure only when there is a failed file.
      return failWith(failCount(result.failed.length, 'file'), result, formatNormalize(result));
    }
    case 'rename-pattern': {
      checkWholeTarget(command, args, flags);
      const result = renamePattern(args[0], { dryRun, replace: values.get('replace'), number: values.get('number'), caseMode: values.get('case'), datePrefix: flags.has('date-prefix'), recursive: flags.has('recursive') });
      // A refused run (a name problem) and a failed file both end as a failure.
      return failWith(result.refused ? 'Nothing was renamed because of problems with the new names. See the report.' : failCount(result.failed.length, 'file'), result, formatRenamePattern(result));
    }
    case 'collapse': {
      checkWholeTarget(command, args, flags);
      const result = collapse(args[0], { dryRun });
      // Skipped items are enough as a report. It ends as a failure only when there is a failed stretch.
      return failWith(failCount(result.failed.length, 'folder chain'), result, formatCollapse(result));
    }
    case 'sort-by': {
      checkWholeTarget(command, args, flags);
      const result = sortBy(args[0], { by: values.get('by'), dryRun, recursive: flags.has('recursive') });
      // Skipped files are enough as a report. It ends as a failure only when there is a file that could not be moved.
      return failWith(failCount(result.failed.length, 'file'), result, formatSort(result));
    }
    case 'sort-docs': {
      checkWholeTarget(command, args, flags);
      const result = sortDocs(args[0], { by: values.get('by'), dryRun, recursive: flags.has('recursive') });
      return failWith(failCount(result.failed.length, 'file'), result, formatSort(result));
    }
    case 'sort-photos': {
      checkWholeTarget(command, args, flags);
      const result = sortPhotos(args[0], { dryRun, recursive: flags.has('recursive') });
      return failWith(failCount(result.failed.length, 'file'), result, formatSort(result));
    }
    case 'extract-all': {
      checkWholeTarget(command, args, flags);
      const result = extractArchives(args[0], { dryRun, removeArchives: flags.has('remove-archives'), onProgress: progress });
      // Skipped items are enough as a report. It ends as a failure only when there is an archive that could not be extracted.
      return failWith(failCount(result.failed.length, 'archive'), result, formatExtractions(result));
    }
    case 'undo': {
      if (args.length > 0) throw new fc.FcError(`undo takes no path. Use --run=ID to choose a run: ${args.join(' ')}`);
      if (force || flags.has('permanent')) throw new fc.FcError('undo never overwrites or permanently deletes, so --force and --permanent cannot be used.');
      if (flags.has('list')) {
        const runs = listRuns({ dir: journal.journalDir(values.get('target')) });
        return done(runs, formatRuns(runs));
      }
      const result = undo({ id: values.get('run'), dryRun, dir: journal.journalDir(values.get('target')), onProgress: progress });
      const report = formatUndo(result);
      // A step that was not touched because the state changed is part of what the user must see, so the run ends as a failure with the report on standard output.
      return done(result, report, result.steps.some((s) => s.status === 'mismatch') ? Object.assign(new fc.FcError(`Some steps were not reversed because the files changed since the run.`), { output: report }) : undefined);
    }
    case 'find-broken': {
      checkWholeTarget(command, args, flags);
      // Found files are enough as a report. It does not touch files, so --dry-run gives the same result.
      const result = findBroken(args[0], { onProgress: progress });
      return done(result, formatBroken(result));
    }
    case 'remove-broken':
    case 'remove-duplicates':
    case 'remove-low-quality':
    case 'remove-same-content':
    case 'remove-junk': {
      checkWholeTarget(command, args, flags);
      const [remover, format] = {
        'remove-broken': [removeBroken, formatRemoveBroken],
        'remove-duplicates': [removeDuplicates, formatRemoveDuplicates],
        'remove-low-quality': [removeLowQuality, formatRemoveLowQuality],
        'remove-same-content': [removeSameContent, formatRemoveSameContent],
        'remove-junk': [removeJunk, formatRemoveJunk],
      }[command];
      // A bare --yes would only be reported after the remover ran, so it is refused first (the preview with --dry-run may carry it).
      if (flags.has('yes') && confirm === undefined && !dryRun) throw new fc.FcError(`Give --yes the confirmation value shown in the list: --yes=VALUE. Run ${command} without --yes to see the list and the value. Nothing was deleted.`);
      // The low-quality standard values are passed on literally, the same as find-low-quality. Other commands were refused above.
      // Only remove-broken prints progress (#99). The other two commands do not accept it.
      const result = remover(args[0], { dryRun, confirm, minHeight: values.get('min-height'), minBitrate: values.get('min-bitrate'), older: values.get('older'), onProgress: progress });
      const report = format(result);
      // Even on failure, the report of the files that were moved goes to standard output. Kept or skipped items are enough as a report.
      const fail = (message) => done(result, report, Object.assign(new fc.FcError(message), { output: report }));
      if (result.failed.length > 0) return fail(`${plural(result.failed.length, 'file')} could not be sent to the Recycle Bin.`);
      if (result.mismatch) return fail('The list differs from when the confirmation value was made, so nothing was deleted. Check the new list.');
      return done(result, report);
    }
    case 'find-duplicates': {
      checkWholeTarget(command, args, flags);
      // Found groups are enough as a report. It does not touch files, so --dry-run gives the same result.
      const result = findDuplicateNames(args[0], { onProgress: progress });
      return done(result, formatDuplicateNames(result));
    }
    case 'find-low-quality': {
      checkWholeTarget(command, args, flags);
      // The value is passed literally and lowQualityCriteria checks it. If it is not an integer (abc, 1.5, an empty value), it refuses and states the value it received.
      // Found files are enough as a report. It does not touch files, so --dry-run gives the same result.
      const result = findLowQuality(args[0], { minHeight: values.get('min-height'), minBitrate: values.get('min-bitrate') });
      return done(result, formatLowQuality(result));
    }
    case 'find': {
      checkWholeTarget(command, args, flags);
      // It does not touch files, so --dry-run gives the same result.
      const result = findFiles(args[0], Object.fromEntries([...values].filter(([name]) => FIND_FLAGS.includes(name))));
      return done(result, formatFind(result));
    }
    case 'clean-downloads': {
      // The folder is optional: without one, the real Downloads folder is looked up (it is named in the first line of the report).
      // It is the folder the journal is kept in, so the two can never differ (#458).
      const folder = args.length === 0 ? [base ?? downloadsFolder()] : args;
      checkWholeTarget(command, folder, flags);
      const target = folder[0];
      // A bare --yes would only be reported after the work was planned, so it is refused first (the preview with --dry-run may carry it).
      if (flags.has('yes') && confirm === undefined && !dryRun) throw new fc.FcError(`Give --yes the confirmation value shown in the list: --yes=VALUE. Run ${command} without --yes to see the list and the value. Nothing was deleted or moved.`);
      const result = cleanDownloads(target, { dryRun, confirm, older: values.get('older'), onProgress: progress });
      const report = formatClean(result);
      const fail = (message) => done(result, report, Object.assign(new fc.FcError(message), { output: report }));
      const failed = result.junkResult.failed.length + (result.sorted?.failed.length ?? 0);
      if (failed > 0) return fail(`${plural(failed, 'file')} could not be sent to the Recycle Bin or moved.`);
      if (result.mismatch) return fail('The list differs from when the confirmation value was made, so nothing was deleted or moved. Check the new list.');
      return done(result, report);
    }
    case 'find-junk': {
      checkWholeTarget(command, args, flags);
      // Found files are enough as a report. It does not touch files, so --dry-run gives the same result.
      const result = findJunk(args[0], { older: values.get('older') });
      return done(result, formatJunk(result));
    }
    case 'find-same-content': {
      checkWholeTarget(command, args, flags);
      // Found groups are enough as a report. It does not touch files, so --dry-run gives the same result.
      const result = findSameContent(args[0], { onProgress: progress });
      return done(result, formatSameContent(result));
    }
    case 'run': {
      need(args, 2, 'run <recipe.json> <target>');
      if (args.length > 2) throw new fc.FcError(`Only one recipe and one target are accepted. Wrap paths that contain spaces in quotes: ${args.join(' ')}`);
      if (/^[A-Za-z]:(?![\\/])/.test(args[1])) throw new fc.FcError(`Write a path after the drive letter: ${args[1]}`);
      if (flags.has('force') || flags.has('permanent')) throw new fc.FcError('run never overwrites or permanently deletes, so --force and --permanent cannot be used.');
      // Each step runs through execute, so the change journal records the whole recipe as one run. --dry-run previews every step.
      const result = runRecipe(args[0], args[1], { execute, dryRun, progress });
      return failWith(recipeFailure(result), result, formatRecipe(result));
    }
    case 'du': {
      checkWholeTarget(command, args, flags);
      // It does not touch files, so --dry-run gives the same result.
      const result = folderSizes(args[0], Object.fromEntries([...values].filter(([name]) => DU_FLAGS.includes(name))));
      return done(result, formatDu(result));
    }
    default:
      throw Object.assign(new fc.FcError(`Unknown command: ${command}`), { unknownCommand: true });
  }
}

module.exports = { execute, parse };
