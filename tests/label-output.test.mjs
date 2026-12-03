import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { buildSheetHtml } from '../src/features/labels/export/sheet-html.ts';
import { mmToPt } from '../src/features/labels/registry/sizes.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRXsAAAAASUVORK5CYII=';
const page = (widthMm = 210, heightMm = 297, uri) => ({ widthMm, heightMm, warnings: [], nodes: uri
  ? [{ kind: 'image', uri, xMm: 5, yMm: 5, wMm: 20, hMm: 20 }] : [] });

function loadOutput({ os = 'android', readError, downloadError, shareAvailable = true, printError, document, Image } = {}) {
  const calls = { files: [], downloads: [], pdf: [], print: [], share: [], deleted: [] };
  class File {
    constructor(...parts) { this.uri = parts.join('/'); this.type = 'image/png'; }
    async base64() { calls.files.push(this.uri); if (readError) throw readError; return PNG; }
    async delete() { calls.deleted.push(this.uri); }
    static async downloadFileAsync(uri, destination) {
      calls.downloads.push(uri);
      if (downloadError) throw downloadError;
      return destination;
    }
  }
  const dependencies = {
    'expo-file-system': { File, Paths: { cache: 'file:///cache' } },
    'expo-print': {
      async printToFileAsync(options) { calls.pdf.push(options); return { uri: 'file:///labels.pdf', numberOfPages: 1 }; },
      async printAsync(options) { calls.print.push(options); if (printError) throw printError; },
    },
    'expo-sharing': { async isAvailableAsync() { return shareAvailable; }, async shareAsync(...args) { calls.share.push(args); } },
    'react-native': { Platform: { OS: os } },
    '../registry/sizes': { mmToPt },
    './sheet-html': { buildSheetHtml },
  };
  const source = readFileSync(new URL('../src/features/labels/export/output.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} };
  runInNewContext(compiled, { module, exports: module.exports, setTimeout, clearTimeout, document, Image,
    require(name) { assert.ok(name in dependencies, `Unexpected dependency: ${name}`); return dependencies[name]; } });
  return { ...module.exports, calls };
}

for (const [name, width, height] of [['A4 portrait', 210, 297], ['A4 landscape', 297, 210],
  ['50 x 30 roll', 50, 30], ['50 x 25 roll', 50, 25], ['40 x 30 roll', 40, 30], ['30 x 50 roll', 30, 50]]) {
  test(`${name}: Android paper cannot truncate the physical artwork`, async () => {
    const api = loadOutput();
    await api.outputLabels({ title: name, pages: [page(width, height)] }, 'share');
    const options = api.calls.pdf[0];
    // expo-print's Android PrintOptions uses Int; fractional points get truncated.
    assert.ok(Math.trunc(options.width) >= mmToPt(width));
    assert.ok(Math.trunc(options.height) >= mmToPt(height));
    assert.ok(options.width - mmToPt(width) < 1);
    assert.equal(api.calls.share.length, 1);
    assert.equal(api.calls.print.length, 0);
  });
}

test('iOS keeps fractional paper sizes and zero margins', async () => {
  const api = loadOutput({ os: 'ios' });
  await api.outputLabels({ title: 'Roll', pages: [page(50, 30)] }, 'share');
  assert.equal(api.calls.pdf[0].width, mmToPt(50));
  assert.equal(api.calls.pdf[0].height, mmToPt(30));
  assert.equal(api.calls.pdf[0].margins.top, 0);
});

test('landscape posters and shelf runners open the print dialog in landscape', async () => {
  const api = loadOutput();
  await api.outputLabels({ title: 'Wide poster', pages: [page(297, 210)] }, 'print');
  assert.equal(api.calls.print[0].orientation, 'landscape');
});

test('Android picked content:// photos are embedded, once per repeated photo', async () => {
  const api = loadOutput();
  const photo = page(210, 297, 'content://media/external/images/1');
  await api.outputLabels({ title: 'Photo posters', pages: [photo, photo] }, 'share');
  assert.ok(api.calls.pdf[0].html.includes(`data:image/png;base64,${PNG}`));
  assert.ok(!api.calls.pdf[0].html.includes('content://'));
  assert.equal(api.calls.files.length, 1);
});

test('unreadable saved/local photos stop export instead of silently creating an incomplete PDF', async () => {
  const api = loadOutput({ readError: new Error('File no longer exists') });
  await assert.rejects(api.outputLabels({ title: 'Saved photo', pages: [page(210, 297, 'file:///expired-photo.png')] }, 'share'), /photo/i);
  assert.equal(api.calls.pdf.length, 0);
  assert.equal(api.calls.share.length, 0);
});

test('remote photos are embedded once before native rendering and temporary downloads are removed', async () => {
  const api = loadOutput();
  const photo = page(210, 297, 'https://example.test/product.png');
  await api.outputLabels({ title: 'Catalogue poster', pages: [photo, photo] }, 'share');
  assert.equal(api.calls.downloads.length, 1);
  assert.ok(api.calls.pdf[0].html.includes(`data:image/png;base64,${PNG}`));
  assert.equal(api.calls.deleted.length, 1);
});

test('failed photo downloads stop export with a recoverable error', async () => {
  const api = loadOutput({ downloadError: new Error('404') });
  await assert.rejects(api.outputLabels({ title: 'Photo', pages: [page(210, 297, 'https://example.test/missing.png')] }, 'share'), /photo/i);
  assert.equal(api.calls.share.length, 0);
});

test('Save/share never silently switches to printing when sharing is unavailable', async () => {
  const api = loadOutput({ shareAvailable: false });
  await assert.rejects(api.outputLabels({ title: 'Labels', pages: [page()] }, 'share'), /shar/i);
  assert.equal(api.calls.print.length, 0);
});

test('a cancelled print is not reported as successful', async () => {
  const api = loadOutput({ os: 'ios', printError: new Error('Printing did not complete') });
  assert.equal(await api.outputLabels({ title: 'Labels', pages: [page()] }, 'print'), 'cancelled');
});

test('mixed physical page sizes fail explicitly rather than clipping later pages', async () => {
  const api = loadOutput();
  await assert.rejects(api.outputLabels({ title: 'Malformed job', pages: [page(), page(297, 210)] }, 'share'), /size/i);
  assert.equal(api.calls.pdf.length, 0);
});

test('photo URIs with quotes remain a single escaped SVG attribute', () => {
  const html = buildSheetHtml([page(210, 297, 'file:///Photo "one" & two.png')]);
  assert.ok(html.includes('Photo &quot;one&quot; &amp; two.png'));
});

function browser({ printError, badPhoto = false, blocked = false } = {}) {
  const events = {};
  const frame = { style: {}, isConnected: false, setAttribute() {}, remove() { this.isConnected = false; } };
  const win = { document: { querySelectorAll: () => badPhoto ? [{ getAttribute: () => 'https://example.test/missing.png' }] : [], fonts: { ready: Promise.resolve() } },
    focus() {}, addEventListener(name, fn) { events[name] = fn; },
    print() { if (printError) throw printError; events.afterprint?.(); } };
  frame.contentWindow = blocked ? null : win;
  class Image { set src(value) { queueMicrotask(() => this.onerror()); } }
  const document = { createElement: () => frame, body: { appendChild() { frame.isConnected = true; queueMicrotask(() => frame.onload?.()); } } };
  return { document, Image, frame, win };
}

test('web print failures reject the job and remove its hidden iframe so the user can retry', async () => {
  const web = browser({ printError: new Error('Printing is blocked') });
  const api = loadOutput({ os: 'web', ...web });
  await assert.rejects(api.outputLabels({ title: 'Labels', pages: [page()] }, 'print'), /Printing is blocked/);
  assert.equal(web.frame.isConnected, false);
});

test('web missing photos reject export instead of reporting an incomplete PDF as successful', async () => {
  const web = browser({ badPhoto: true });
  const api = loadOutput({ os: 'web', ...web });
  await assert.rejects(api.outputLabels({ title: 'Labels', pages: [page()] }, 'print'), /photo/i);
  assert.equal(web.frame.isConnected, false);
});

test('web labels print their own document, set the PDF title, and clean up after printing', async () => {
  const web = browser();
  const api = loadOutput({ os: 'web', ...web });
  assert.equal(await api.outputLabels({ title: 'My label sheet', pages: [page()] }, 'print'), 'print_dialog');
  assert.equal(web.win.document.title, 'My label sheet');
  assert.ok(web.frame.srcdoc.includes('@page'));
  assert.equal(web.frame.isConnected, false);
  assert.equal(api.calls.print.length, 0);
});
