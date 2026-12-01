// Turns whatever photo a phone uploads into a JPEG the receipt reader can use.
//
// Claude's image API only takes JPEG/PNG/GIF/WebP and rejects anything over
// 5 MB, but current phones hand us HEIC (iPhone) or WebP/AVIF (Android), and
// 12-48 megapixel photos that blow past the size cap. So every receipt photo
// is decoded, rotated upright per its EXIF tag, shrunk, and re-encoded.

const sharp = require('sharp');
const decodeHeic = require('heic-decode');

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

async function prepareReceiptImage(inputBuffer) {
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

module.exports = { prepareReceiptImage, isHeic };
