// Run by prepareReceiptImage (src/image.js) as its own process: photo in on
// stdin, JPEG out on stdout, error message on stderr.
const { convertReceipt } = require('./image');

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', async () => {
  try {
    const { buffer } = await convertReceipt(Buffer.concat(chunks));
    process.stdout.write(buffer);
  } catch (e) {
    process.stderr.write(e.message);
    process.exitCode = 1;
  }
});
