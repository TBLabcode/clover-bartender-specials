// Turns whatever photo a phone uploads into a JPEG the receipt reader can use.
//
// Claude's image API only takes JPEG/PNG/GIF/WebP and rejects anything over
// 5 MB, but current phones hand us HEIC (iPhone) or WebP/AVIF (Android), and
// 12-48 megapixel photos that blow past the size cap. So every receipt photo
// is decoded, rotated upright per its EXIF tag, shrunk, and re-encoded.

const sharp = require('sharp');
const convertHeic = require('heic-convert');

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);

// HEIC/HEIF files are an ISO-BMFF container: bytes 4-8 are "ftyp", then a
// brand. Checking the bytes (not the filename or MIME type) because iOS and
// some browsers label a HEIC upload as image/jpeg or application/octet-stream.
function isHeic(buffer) {
  return buffer.length > 12 && buffer.toString('ascii', 4, 8) === 'ftyp' && HEIC_BRANDS.has(buffer.toString('ascii', 8, 12));
}

const MAX_BYTES = 4 * 1024 * 1024; // comfortably under the API's 5 MB limit
const LONG_EDGE_STEPS = [3000, 2200, 1600];

async function prepareReceiptImage(inputBuffer) {
  let buffer = inputBuffer;
  if (isHeic(buffer)) {
    buffer = Buffer.from(await convertHeic({ buffer, format: 'JPEG', quality: 0.92 }));
  }

  let out;
  for (const edge of LONG_EDGE_STEPS) {
    out = await sharp(buffer)
      .rotate()
      .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .toBuffer();
    if (out.length <= MAX_BYTES) break;
  }
  return { buffer: out, mimeType: 'image/jpeg' };
}

module.exports = { prepareReceiptImage, isHeic };
