// Reads a photo of a delivery/purchase receipt and extracts line items
// (product name, bottle size, bottle count) using Claude's vision API.

const axios = require('axios');

const DRY_RUN = process.env.RECEIPT_DRY_RUN === 'true';

// Anthropic retires old models on a schedule (claude-sonnet-4-5 went away
// 2026-11-30 and every receipt upload started failing with a 404), so the
// model is overridable via RECEIPT_MODEL on Render without a code change.
const RECEIPT_MODEL = process.env.RECEIPT_MODEL || 'claude-sonnet-5';

// Distributor shorthand that the reader must expand every time, whatever the AI
// model decides on a given day. Added 12/21 after "LIT" (Adams' code for Miller
// Lite) stopped being recognized once the model changed. A code is only expanded
// when the reader left the line unexpanded, and "LIT" is skipped when it sits
// after a number ("1 LIT" is a liter) or the bottle is 700 ml or larger.
const SHORTHAND = [
  { re: /(?<!\d\s?)\bLIT\b/i, full: 'Miller Lite', beerOnly: true },
  { re: /\bMHL\b/i, full: 'Miller High Life' },
  { re: /\bMGD\b/i, full: 'Miller Genuine Draft' },
  { re: /\bBL\b/i, full: 'Bud Light', beerOnly: true },
  { re: /\bPBR\b/i, full: 'Pabst Blue Ribbon' },
  { re: /\bNAT(?:TY| LT)\b/i, full: 'Natural Light' },
];

function expandShorthand(line) {
  const printed = String((line && line.name) || '');
  const shown = String((line && line.displayName) || printed);
  const big = Number(line && line.sizeMl) >= 700;
  for (const s of SHORTHAND) {
    if (s.beerOnly && big) continue;
    if (s.re.test(printed) && !shown.toLowerCase().includes(s.full.toLowerCase())) {
      return { ...line, displayName: s.full };
    }
  }
  return line;
}

const MOCK_LINES = [
  { name: 'GREY GOOSE 750', displayName: 'Grey Goose', code: 'GG750', sizeMl: 750, caseCount: null, unitsPerCase: null, count: 6 },
  { name: 'COORS LT 24PK CAN', displayName: 'Coors Light', code: '', sizeMl: null, rawSize: '24-pack cans', caseCount: 1, unitsPerCase: 24, count: 24 },
];

// Returns an array of line items extracted from the photo:
//   name          - the product name exactly as printed on the receipt
//   displayName   - a clean, recognizable product name (brand abbreviations expanded,
//                   e.g. "F/C" -> "Finest Call", "VDKA" -> "Vodka", "RTU" -> "Ready to Use"),
//                   used for matching against the real item catalog. Same as `name` if
//                   nothing needed expanding.
//   code          - distributor/product/SKU code printed on the line, if any ('' if none)
//   sizeMl        - bottle/can size in milliliters if determinable from the printed size
//                   (e.g. 750, 1000, 250), else null
//   rawSize       - whatever size text is printed, if sizeMl couldn't be pinned to a number
//   caseCount     - number of cases/cartons shipped, if the receipt bills by the case (else null)
//   unitsPerCase  - individual bottles/cans per case, if printed (else null)
//   count         - TOTAL individual bottles/units received. When the receipt shows a case
//                   quantity and a units-per-case count, this MUST be caseCount * unitsPerCase,
//                   not the raw case number.
async function extractReceiptLines(imageBuffer, mimeType, opts = {}) {
  if (DRY_RUN) {
    console.log('[DRY RUN] Would send receipt photo to Claude for extraction');
    if (!opts.ledger) return MOCK_LINES;
    return MOCK_LINES.map((l, i) => ({ ...l, lineTotal: i === 0 ? 168.0 : 28.8, invoiceNumber: 'MOCK-1001', invoiceDate: '2026-12-07', vendor: 'Mock Distributing' }))
      .concat([{ name: 'GUINNESS DRAUGHT 1/2 BBL KEG', displayName: 'Guinness Draught', code: '', sizeMl: null, rawSize: '1/2 barrel keg', caseCount: null, unitsPerCase: null, count: 1, kegSize: 'half barrel', lineTotal: 195.0, invoiceNumber: 'MOCK-1001', invoiceDate: '2026-12-07', vendor: 'Mock Distributing' }]);
  }
  // Venues that track stock in the app's own ledger (no POS inventory) also
  // want kegs, the price paid per line, and the invoice header. Last Resort
  // (Clover) doesn't pass opts.ledger, so its prompt and results are unchanged.
  const confirmNote = opts.confirmation
    ? '\n\nTHIS DOCUMENT IS AN ORDER CONFIRMATION, not an invoice: it lists what the vendor says it will deliver. ' +
      'Put the confirmation/order number in "invoiceNumber" and the expected delivery date in "invoiceDate". ' +
      'Quantities are quantities being delivered; leave out lines marked out of stock, backordered or cancelled ' +
      '(or set their count to 0).'
    : '';
  const ledgerNote = (opts.ledger
    ? '\n\nEXTRA RULES FOR THIS VENUE (these override the skip rules above): DO include draft/keg ' +
      'lines as countable products: set "count" to the number of kegs received and "kegSize" to one of ' +
      '"half barrel", "sixtel", "quarter barrel", "other" (leave out deposit and rental lines). ' +
      'Also add to EVERY line object: "lineTotal" (the extended price billed for that line in dollars, ' +
      'a number, or null), "invoiceNumber" (the invoice/ticket number printed on the document, or ""), ' +
      '"invoiceDate" (yyyy-mm-dd, or ""), and "vendor" (the distributor/seller name at the top, or ""). ' +
      'Repeat the same invoiceNumber, invoiceDate and vendor on every line.'
    : '') + confirmNote;

  const response = await axios.post(
    'https://api.anthropic.com/v1/messages',
    {
      model: RECEIPT_MODEL,
      // 2048 was enough for a small receipt but silently truncated the JSON
      // array mid-object on a large one (e.g. a 25-line liquor order) before
      // it ever reached a closing "]" - the regex below then finds no valid
      // array at all and throws, which looks like a total extraction
      // failure rather than what it actually was: running out of room.
      max_tokens: 8192,
      messages: [
        {
          role: 'user',
          content: [
            opts.text
              ? { type: 'text', text: `The document, as pasted text:\n\n${String(opts.text).slice(0, 60000)}` }
              : opts.pdf
                ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: opts.pdf.toString('base64') } }
                : { type: 'image', source: { type: 'base64', media_type: mimeType, data: imageBuffer.toString('base64') } },
            {
              type: 'text',
              text:
                'This is a photo of a delivery or purchase receipt/invoice for a bar, likely from an ' +
                'alcohol distributor. Extract every line item that represents alcohol or drink product ' +
                'received in bottles, cans, or other individually-countable units (including mixers, ' +
                'energy drinks, garnish syrups, etc.). SKIP lines that don\'t fit that shape: draft/keg ' +
                'beer billed by volume (e.g. "Beer 18.0000 Gallons" with no case or bottle count), keg ' +
                'deposits, container/CO2 rentals, and other $0.00 or informational lines that aren\'t an ' +
                'actual countable product received — this app only tracks bottle/can-style inventory, so ' +
                'a line with no real unit count would just produce a broken, unfillable row. Distributor invoices ' +
                'often use heavy abbreviations — for liquor: "F/C" = Finest Call, "VDKA" = Vodka, "RTU" = ' +
                'Ready to Use, "LS" = Long Sleeve/Slim can; for beer: "MHL" = Miller High Life (NOT ' +
                'Michelob), "MGD" = Miller Genuine Draft, "BL" = Bud Light, "PBR" = Pabst Blue Ribbon, ' +
                '"NATTY"/"NAT LT" = Natural Light, "LIT" = Miller Lite (Adams). Use your knowledge of common liquor/beer brands and ' +
                'distributor shorthand to recognize the actual product, don\'t just transcribe letters — ' +
                'but a short 2-4 letter code can look like several different brands, so only expand it ' +
                'when you\'re genuinely confident which brand it is, not your first guess at a plausible ' +
                'one.\n\n' +
                'For each line, identify:\n' +
                '- "name": the product name exactly as printed on the line.\n' +
                '- "displayName": a clean, human-readable product name with abbreviations expanded and ' +
                'the real brand/product identified (e.g. "F/C SWEET/SOUR RTU" -> "Finest Call Sweet & ' +
                'Sour Mix"). If you cannot confidently identify the product beyond what\'s printed, repeat ' +
                '"name" here rather than guessing.\n' +
                '- "code": the distributor/product/SKU code printed on that line, if any (a short ' +
                'alphanumeric code, separate from any UPC barcode number — empty string if none).\n' +
                '- "sizeMl": the bottle/can size in milliliters as a number if the receipt states or ' +
                'implies a metric size (e.g. "750 ML" -> 750, "1 LT" -> 1000, "250 ML" -> 250), else null.\n' +
                '- "rawSize": whatever size text is printed, if sizeMl is null or as a backup reference.\n' +
                '- "caseCount": if the invoice bills this line by the case/carton (look for a column ' +
                'labeled like "Cs", "Cases", "Ctn", "Qty"), the number of cases shipped — else null.\n' +
                '- "unitsPerCase": the TRUE total number of individual bottles/cans in ONE case. Case ' +
                'configuration is shown differently across distributors — check for all of these:\n' +
                '  (a) A plain units-per-case column (e.g. "BPC", "Pack", "Per Cs") — use that number ' +
                'directly.\n' +
                '  (b) Embedded in the product name as "X/Y" (e.g. "2/12" or "3/8"): this means X sub-' +
                'packs of Y units EACH per case, so unitsPerCase = X * Y (e.g. "2/12 12oz Bottle" = 2 ' +
                'twelve-packs per case = 24 bottles per case, NOT 12). If there\'s also a separate column ' +
                'showing total sub-packs shipped for the line (often labeled "Packs"), it should equal ' +
                'caseCount * X — use it to confirm you\'ve identified X correctly.\n' +
                '  (c) Embedded as "N/size Loose" or "N/size Lse" (e.g. "24/12 Lse Can"): here there is NO ' +
                'sub-pack — the case just holds N individual loose units directly (24 loose 12oz cans per ' +
                'case), so unitsPerCase = N, do not multiply further.\n' +
                'Get this right — it is the single most error-prone field. Show your reasoning is correct ' +
                'by making sure caseCount * unitsPerCase never contradicts a "Packs" or similar total-' +
                'sub-packs column when one is printed.\n' +
                '- "count": the TOTAL number of individual bottles/cans/units received = caseCount * ' +
                'unitsPerCase whenever both are known — never just the raw case number or the raw sub-pack ' +
                'number. If the invoice already states an individual unit/bottle quantity directly with no ' +
                'case structure at all, use that instead and leave caseCount/unitsPerCase null.\n\n' +
                'Respond with ONLY a JSON array, no other text, in this exact shape: ' +
                '(extra fields from the venue rules, if any, are added to each object) ' +
                '[{"name": "...", "displayName": "...", "code": "...", "sizeMl": 750, "rawSize": "", ' +
                '"caseCount": null, "unitsPerCase": null, "count": 6}]' + ledgerNote,
            },
          ],
        },
      ],
    },
    {
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
    }
  );

  const text = (response.data.content || []).map((b) => b.text || '').join('');
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  if (!jsonMatch) throw new Error('Could not find a JSON line-item list in the extraction response');
  return JSON.parse(jsonMatch[0]).map(expandShorthand);
}

module.exports = { extractReceiptLines, expandShorthand };
