// Run: node scripts/receipt-image-test.js  — invoice photos are converted in a helper process.
const fs = require('fs'); const path = require('path'); const sharp = require('sharp');
const { prepareReceiptImage } = require('../src/image');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
(async () => {
  const heic = fs.readFileSync(path.join(__dirname, 'fixtures', 'tiny.heic'));
  let out = await prepareReceiptImage(heic); let meta = await sharp(out.buffer).metadata();
  ok(out.mimeType === 'image/jpeg' && meta.format === 'jpeg' && meta.width === 320 && meta.height === 240, 'an iPhone HEIC photo comes back as a JPEG');
  const big = await sharp({ create: { width: 6000, height: 4000, channels: 3, background: '#c33' } }).jpeg().toBuffer();
  meta = await sharp((await prepareReceiptImage(big)).buffer).metadata();
  ok(meta.width === 3000 && meta.height === 2000, 'a large photo is shrunk');
  const [bad, next] = await Promise.allSettled([prepareReceiptImage(Buffer.from('not a photo')), prepareReceiptImage(heic)]);
  ok(bad.status === 'rejected' && bad.reason.message.length > 0, 'a broken file gives an error message');
  ok(next.status === 'fulfilled', 'and does not block the next photo');
  console.log(fails ? `\n${fails} FAILED` : '\nall receipt image checks passed'); process.exit(fails ? 1 : 0);
})();
