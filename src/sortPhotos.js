'use strict';

// sort-photos (#389): photos go into YYYY/YYYY-MM folders by the date taken stored in the photo (EXIF), and screenshots into Screenshots.
// A photo without a date taken falls back to the modified time and the report says so. It builds its plan with the shared sort engine (src/sort.js).
const path = require('node:path');
const { planSortWith, applySort, monthFolder, withVideo } = require('./sort');
const { readTakenDate } = require('./exif');

const PHOTO_EXTENSIONS = new Set('.jpg .jpeg .png .heic .heif .tif .tiff .webp .dng .cr2 .nef .arw'.split(' '));
const SCREENSHOTS_FOLDER = 'Screenshots';

// File names the screenshot tools give: Windows (Screenshot 2026-11-05 ..., 스크린샷, 화면 캡처), Android (Screenshot_), macOS (Screen Shot ...).
// The English names need a separator, a digit or the extension after them, so a photo called Screenshots_from_trip.jpg or screenshot-lake.jpg is not taken for one.
const SCREENSHOT_NAME = /^(?:(?:screenshot|screen[ _]shot)(?:[_ (]|\d|\.\w+$)|스크린샷|화면 캡처)/i;

const FALLBACK_NOTE = 'no date taken, used the modified time';

function photoFolder(file) {
  if (!PHOTO_EXTENSIONS.has(path.extname(file.name).toLowerCase())) return { ignore: true };
  // An image with the name of a video next to it is either a photo of its own (a Live Photo, IMG_1.JPG and IMG_1.MOV) or the video's thumbnail. Only a photo has a date taken (#470).
  if (file.video === undefined && SCREENSHOT_NAME.test(file.name)) return { folder: SCREENSHOTS_FOLDER };
  const taken = readTakenDate(file.real);
  if (taken) return { folder: `${taken.year}/${taken.year}-${String(taken.month).padStart(2, '0')}` };
  if (file.video !== undefined) return { stay: `${withVideo(file.video)} because it has no date taken, so it looks like the thumbnail of the video.` };
  const month = monthFolder(file.stat.mtime);
  return { folder: `${month.slice(0, 4)}/${month}`, note: FALLBACK_NOTE };
}

function sortPhotos(dir, { dryRun = false, recursive = false } = {}) {
  return applySort(planSortWith(dir, photoFolder, { recursive }), { dryRun });
}

module.exports = { PHOTO_EXTENSIONS, SCREENSHOT_NAME, FALLBACK_NOTE, photoFolder, sortPhotos };
