// Real-PDF checks for every Labels tool. Uses synthetic products only.
// node --import ./scripts/register-ts-hook.mjs scripts/check-label-pdfs.mjs
// Requires Chromium and mutool. PDFs/evidence stay in /tmp unless overridden.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSheetHtml } from '../src/features/labels/export/sheet-html.ts';
import { createCustomItem, setPriceText } from '../src/features/labels/model/label-item.ts';
import { addEntry, changeLayout, newEntry, readMixedState } from '../src/features/labels/model/mixed.ts';
import { MIXED_LAYOUTS, TEMPLATES } from '../src/features/labels/registry/manifest.ts';
import { STANDARD_SHELF_SHEET, mmToPt } from '../src/features/labels/registry/sizes.ts';
import { buildMixedJob } from '../src/features/labels/render/mixed-sheet.ts';
import { composeGridPages, composeTemplatePages } from '../src/features/labels/render/print-jobs.ts';
import { renderSticker } from '../src/features/labels/render/reduced-sticker.ts';
import { expandInstances, paginate } from '../src/features/labels/render/sheet-layout.ts';
import { renderShelfLabel } from '../src/features/labels/render/shelf-label.ts';
import { itemToShelfContent } from '../src/features/labels/render/shelf-settings.ts';
import { composeRunnerPages, readRunnerSettings, renderRunner } from '../src/features/labels/render/shelf-runner.ts';
import { STICKER_PRESETS, itemToStickerContent } from '../src/features/labels/render/sticker-settings.ts';
import { itemToTalkerContent, readTalkerSettings } from '../src/features/labels/render/talker-settings.ts';
import { renderTemplate } from '../src/features/labels/render/templates.ts';

const dir = process.env.PAYMI_LABEL_PDF_DIR || '/tmp/paymi-label-pdfs';
mkdirSync(dir, { recursive: true });
const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRXsAAAAASUVORK5CYII=';
function product(index = 1) {
  const item = setPriceText(createCustomItem('5010511482313'), `${index}.99`);
  return { ...item, snapshot: { ...item.snapshot, displayName: `Test Product ${index}`, imageUri: photo },
    wasText: '4.99', offerQuantityText: '2', offerTotalText: '3.50' };
}
const jobs = [];
const add = (name, pages, texts = []) => {
  assert.ok(pages.length, `${name}: no pages`);
  for (const page of pages) assert.deepEqual(page.warnings, [], `${name}: layout warnings`);
  jobs.push({ name, pages, texts });
};

for (const design of ['standard', 'tobacco', 'full_yellow', 'half_yellow']) {
  const item = { ...product(), copies: 22 };
  const c = renderShelfLabel(design, itemToShelfContent(item), {
    penceSameSize: true, priceOnRight: true, barcodeDownSide: false, widthRatio: 1, colouredStock: false,
  });
  add(`shelf-${design}`, composeGridPages(paginate(expandInstances([item]), 1, STANDARD_SHELF_SHEET), () => c, STANDARD_SHELF_SHEET), ['£1.99']);
}
for (const preset of STICKER_PRESETS) {
  for (const design of ['reduced', 'was_now', 'price']) {
    const c = renderSticker(design, itemToStickerContent(product(), 'REDUCED'), {
      ...preset, background: 'yellow', textColour: 'black',
    });
    add(`roll-${preset.widthMm}x${preset.heightMm}-${design}`, [c, c], ['£1.99']);
  }
}
for (const template of TEMPLATES) {
  const contents = Array.from({ length: template.productSlots }, (_, i) => itemToTalkerContent(product(i + 1), readTalkerSettings({})));
  const c = renderTemplate(template.id, contents);
  add(`${template.id}-photo`, composeTemplatePages(c, 2), template.id === 'T16' ? [] : ['£']);
}
// Exercise text-only templates and repeated jobs after saved pages are deserialized.
const textPoster = renderTemplate('T24', [{ name: 'Without photo', priceMinor: 199 }]);
add('poster-no-photo', composeTemplatePages(textPoster, 2), ['£1.99']);
add('recent-poster-reprint', JSON.parse(JSON.stringify(composeTemplatePages(textPoster, 2))), ['£1.99']);

for (const layout of MIXED_LAYOUTS) {
  let state = changeLayout(readMixedState({}), layout.id);
  const items = [];
  const cells = layout.isCustom ? [{ sizeId: 'SHELF_8X3' }, { sizeId: 'SHELF_4X3' }, { sizeId: 'ALCOHOL_SQUARE' }] : layout.cells;
  cells.forEach((cell, slot) => {
    const item = product();
    items.push(item);
    const template = TEMPLATES.find(t => t.sizeId === cell.sizeId);
    const entry = { ...newEntry(cell.sizeId, template.id), itemId: item.id, copies: layout.isCustom ? 3 : 1 };
    state = addEntry(state, entry, layout.isCustom ? undefined : slot);
  });
  const job = buildMixedJob(state, items);
  assert.deepEqual(job.issues, [], `${layout.id}: validation`);
  // M03's first compatible design is T16 Circle Badge, which intentionally has no price.
  add(`mixed-${layout.id}`, job.pages, layout.id === 'M03' ? ['TEST PRODUCT 1'] : ['£1.99']);
}
for (const height of [30, 39]) {
  const strip = renderRunner({ ...readRunnerSettings({}), heightMm: height, headline: 'SALE', support: 'SAVE NOW' });
  add(`runner-${height}-overflow`, composeRunnerPages(strip, 10), ['SALE']);
}

const results = [];
for (const job of jobs) {
  if (process.env.PAYMI_LABEL_PDF_FILTER && !job.name.includes(process.env.PAYMI_LABEL_PDF_FILTER)) continue;
  const html = join(dir, `${job.name}.html`);
  const pdf = join(dir, `${job.name}.pdf`);
  writeFileSync(html, buildSheetHtml(job.pages));
  try {
    execFileSync(process.env.PAYMI_CHROMIUM || 'chromium', ['--headless=new', '--no-sandbox', '--disable-gpu',
      '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-pdf-header-footer',
      `--print-to-pdf=${pdf}`, `file://${html}`], { stdio: 'pipe', timeout: 30000 });
    const raw = readFileSync(pdf, 'latin1');
    const boxes = [...raw.matchAll(/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/g)]
      .map(m => [Number(m[3]) - Number(m[1]), Number(m[4]) - Number(m[2])]);
    assert.equal(boxes.length, job.pages.length, 'PDF page count differs from the requested copies/sheets');
    boxes.forEach(([w, h], i) => {
      assert.ok(Math.abs(w - mmToPt(job.pages[i].widthMm)) < 1, `width: ${w}`);
      assert.ok(Math.abs(h - mmToPt(job.pages[i].heightMm)) < 1, `height: ${h}`);
    });
    const text = execFileSync('mutool', ['draw', '-q', '-F', 'txt', '-o', '-', pdf], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    for (const value of job.texts) assert.ok(text.replace(/\s/g, '').includes(value.replace(/\s/g, '')), `Missing PDF text: ${value}`);
    const hasImages = job.pages.some(p => p.nodes.some(n => n.kind === 'image'));
    if (hasImages) assert.match(raw, /\/Subtype\s*\/Image/, 'Product photo missing from PDF');
    assert.doesNotMatch(text, /Needs price|Add product|Sample product/, 'Preview placeholders leaked into PDF');
    results.push({ name: job.name, passed: true, pages: boxes.length, pagePoints: boxes[0], hasImages });
    console.log(`PASS ${job.name}: ${boxes.length} pages`);
  } catch (error) {
    results.push({ name: job.name, passed: false, error: error.message });
    console.log(`FAIL ${job.name}: ${error.message}`);
  }
}
const resultFile = process.env.PAYMI_LABEL_PDF_FILTER ? 'filtered-results.json' : 'results.json';
writeFileSync(join(dir, resultFile), JSON.stringify({ engine: 'Chromium (not a native-device test)', results }, null, 2));
const failures = results.filter(r => !r.passed);
console.log(`${results.length - failures.length}/${results.length} PDF jobs passed. Evidence: ${dir}`);
process.exitCode = failures.length ? 1 : 0;
