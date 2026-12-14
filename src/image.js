// Turns whatever photo a phone uploads into a JPEG the receipt reader can use.
//
// Claude's image API only takes JPEG/PNG/GIF/WebP and rejects anything over
// 5 MB, but current phones hand us HEIC (iPhone) or WebP/AVIF (Android), and
// 12-48 megapixel photos that blow past the size cap. So every receipt photo
// is decoded, rotated upright per its EXIF tag, shrunk, and re-encoded.

const path = require('path');
const { execFile } = require('child_process');
const sharp = require('sharp');

// The servers have 512 MB: don't let the image library hold on to old photos or
// work on several at once.
sharp.cache(false);
sharp.concurrency(1);

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);

// HEIC/HEIF files are an ISO-BMFF container: bytes 4-8 are "ftyp", then a
// brand. Checking the bytes (not the filename or MIME type) because iOS and
// some browsers label a HEIC upload as image/jpeg or application/octet-stream.
function isHeic(buffer) {
  return buffer.length > 12 && buffer.toString('ascii', 4, 8) === 'ftyp' && HEIC_BRANDS.has(buffer.toString('ascii', 8, 12));
}

// Decoding HEIC costs roughly 25 MB of RAM per megapixel (a 12MP iPhone photo
// peaks near 380 MB), and the servers have 512 MB total, so a bigger one
// would get the whole app OOM-killed. Phones on the default JPEG-converting
// upload path never hit this; it only guards raw HEIC files (Files app,
// some Androids). The size comes from the file header, before any decoding.
const MAX_HEIC_PIXELS = 13e6;

function heicPixels(buffer) {
  let max = 0;
  for (let i = buffer.indexOf('ispe'); i !== -1 && i + 16 <= buffer.length; i = buffer.indexOf('ispe', i + 4)) {
    max = Math.max(max, buffer.readUInt32BE(i + 8) * buffer.readUInt32BE(i + 12));
  }
  return max;
}

const MAX_BYTES = 4 * 1024 * 1024; // comfortably under the API's 5 MB limit
const LONG_EDGE_STEPS = [3000, 2200, 1600];

async function convertReceipt(inputBuffer) {
  let input = inputBuffer;
  let options;
  if (isHeic(inputBuffer)) {
    const pixels = heicPixels(inputBuffer);
    if (pixels > MAX_HEIC_PIXELS) {
      throw new Error(
        `That HEIC photo is too large to convert (about ${Math.round(pixels / 1e6)} megapixels). ` +
        'Retake it as a JPEG (iPhone: Settings > Camera > Formats > Most Compatible) or pick a smaller copy.'
      );
    }
    const decodeHeic = require('heic-decode'); // loaded here so only the helper pays for it
    const img = await decodeHeic({ buffer: inputBuffer });
    input = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    options = { raw: { width: img.width, height: img.height, channels: 4 } };
  }

  let out;
  for (const edge of LONG_EDGE_STEPS) {
    out = await sharp(input, options)
      .rotate()
      .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .toBuffer();
    if (out.length <= MAX_BYTES) break;
  }
  return { buffer: out, mimeType: 'image/jpeg' };
}

// Decoding a receipt photo (above all an iPhone HEIC) takes a few hundred MB
// that Node never gives back, which left the app one upload away from crashing.
// So it runs in a short-lived helper process: when that exits, the memory is gone.
function prepareReceiptImage(inputBuffer) {
  return new Promise((resolve, reject) => {
    const helper = execFile(
      process.execPath,
      [path.join(__dirname, 'receipt-image-helper.js')],
      { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 90000 },
      (err, stdout, stderr) => {
        if (!err) return resolve({ buffer: stdout, mimeType: 'image/jpeg' });
        reject(new Error(stderr.toString().trim() || 'Could not convert that photo. Try a smaller copy.'));
      },
    );
    helper.stdin.on('error', () => {}); // the callback above reports the failure
    helper.stdin.end(inputBuffer);
  });
}

// Instagram only accepts photos between 4:5 (tall) and 1.91:1 (wide) and answers
// "The aspect ratio is not supported" to anything else, e.g. a 3:4 phone portrait
// or a tall screenshot. Facebook takes any shape, so the original goes to
// Facebook and this padded copy (the photo shown whole, on a blurred, enlarged
// copy of itself) goes to Instagram. Returns null when the photo already fits.
const IG_MIN_RATIO = 0.8;
const IG_MAX_RATIO = 1.91;
const IG_LONG_EDGE = 1440; // Instagram shows at most 1080 x 1350

async function prepareInstagramImage(inputPath) {
  // The header alone says whether padding is needed, without decoding the photo.
  const meta = await sharp(inputPath).metadata();
  const sideways = (meta.orientation || 1) >= 5; // phone held upright: stored on its side
  const ratio = sideways ? meta.height / meta.width : meta.width / meta.height;
  if (ratio >= IG_MIN_RATIO - 0.005 && ratio <= IG_MAX_RATIO + 0.005) return null;

  // Shrink before doing anything else. Padding the full-size photo took 360 MB
  // for a 12 MP phone picture and crashed the 512 MB server.
  const photo = await sharp(inputPath)
    .rotate()
    .resize({ width: IG_LONG_EDGE, height: IG_LONG_EDGE, fit: 'inside', withoutEnlargement: true })
    .flatten()
    .jpeg({ quality: 95 })
    .toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = photo.info;
  const tooTall = w / h < IG_MIN_RATIO;
  const canvasW = tooTall ? Math.ceil(h * IG_MIN_RATIO) : w;
  const canvasH = tooTall ? h : Math.ceil(w / IG_MAX_RATIO);
  // The backdrop is blurred anyway, so blur a small copy and enlarge it.
  const small = await sharp(photo.data)
    .resize(Math.ceil(canvasW / 8), Math.ceil(canvasH / 8), { fit: 'cover' })
    .blur(4)
    .modulate({ brightness: 0.7 })
    .toBuffer();
  const backdrop = await sharp(small).resize(canvasW, canvasH, { fit: 'fill' }).toBuffer();
  return sharp(backdrop)
    .composite([{ input: photo.data, left: Math.round((canvasW - w) / 2), top: Math.round((canvasH - h) / 2) }])
    .jpeg({ quality: 88 })
    .toBuffer();
}

// Photos are processed one at a time across everyone using the app, so two
// people posting (or a post and an invoice upload) at once can't add up.
let queue = Promise.resolve();
function oneAtATime(fn) {
  return (...args) => {
    const run = queue.then(() => fn(...args));
    queue = run.catch(() => {}); // a bad photo must not block the next one
    return run;
  };
}

module.exports = {
  prepareReceiptImage: oneAtATime(prepareReceiptImage),
  prepareInstagramImage: oneAtATime(prepareInstagramImage),
  convertReceipt, // only for receipt-image-helper.js
  isHeic,
  IG_MIN_RATIO,
  IG_MAX_RATIO,
};
