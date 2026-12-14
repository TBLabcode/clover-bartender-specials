// Instagram only takes 4:5 to 1.91:1 photos; anything else gets a padded copy.
const sharp = require('sharp'); const os = require('os'); const path = require('path'); const fs = require('fs');
const { prepareInstagramImage } = require('../src/image');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const make = async (w, h) => { const f = path.join(os.tmpdir(), `ig-${w}x${h}-${Date.now()}.jpg`); await sharp({ create: { width: w, height: h, channels: 3, background: '#c33' } }).jpeg().toFile(f); return f; };
(async () => {
  const dims = async (buf) => { const m = await sharp(buf).metadata(); return { w: m.width, h: m.height, r: m.width / m.height }; };
  ok((await prepareInstagramImage(await make(1000, 1000))) === null, 'square photo is left alone');
  ok((await prepareInstagramImage(await make(1080, 1350))) === null, '4:5 photo is left alone');
  ok((await prepareInstagramImage(await make(1910, 1000))) === null, '1.91:1 photo is left alone');
  let out = await prepareInstagramImage(await make(1500, 2000)); let d = await dims(out);
  ok(out && d.r >= 0.795 && d.r <= 0.805, `3:4 portrait is padded to 4:5 (${d.w}x${d.h})`);
  out = await prepareInstagramImage(await make(1000, 3000)); d = await dims(out);
  ok(d.r >= 0.795 && d.r <= 0.805, `tall screenshot is padded to 4:5 (${d.w}x${d.h})`);
  out = await prepareInstagramImage(await make(3000, 1000)); d = await dims(out);
  ok(d.r >= 1.9 && d.r <= 1.92, `panorama is padded to 1.91:1 (${d.w}x${d.h})`);
  ok(d.w <= 1440 && out.length < 7 * 1024 * 1024, 'padded copy is capped in size');
  // A phone held upright stores the picture on its side with a rotate flag.
  const sideways = path.join(os.tmpdir(), `ig-exif-${Date.now()}.jpg`);
  await sharp({ create: { width: 4032, height: 3024, channels: 3, background: '#c33' } }).jpeg().withMetadata({ orientation: 6 }).toFile(sideways);
  out = await prepareInstagramImage(sideways); d = out && await dims(out);
  ok(out && d.r >= 0.795 && d.r <= 0.805, `sideways-stored portrait is turned upright and padded (${d && d.w}x${d && d.h})`);
  // A broken file must not stop the photos queued behind it.
  const bad = path.join(os.tmpdir(), `ig-bad-${Date.now()}.jpg`); fs.writeFileSync(bad, 'not a photo');
  const [first, second] = await Promise.allSettled([prepareInstagramImage(bad), prepareInstagramImage(await make(1500, 2000))]);
  ok(first.status === 'rejected' && second.status === 'fulfilled' && second.value, 'a bad photo does not block the next one');
  console.log(fails ? `\n${fails} FAILED` : '\nall instagram image checks passed'); process.exit(fails ? 1 : 0);
})();
