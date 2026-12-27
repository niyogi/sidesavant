#!/usr/bin/env node
// Dependency-free tests for PDF line reconstruction.
//   node scripts/pdf.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis;
globalThis.DOMMatrix = class DOMMatrix {};
globalThis.ImageData = class ImageData {};
globalThis.Path2D = class Path2D {};
globalThis.chrome = {
  runtime: { getURL: (relative) => pathToFileURL(path.join(root, 'extension', relative)).href },
};
eval(fs.readFileSync(path.join(root, 'extension/panel/pdf.js'), 'utf8'));
const { lineText } = globalThis.SideSavantPDF;

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ok  ' + name);
  } catch (error) {
    console.error('  FAIL ' + name);
    throw error;
  }
}

const run = (str, x, dir = 'rtl') => ({ str, x, dir, width: 16.008, size: 12 });

test('sorts LTR runs left-to-right and keeps the gap', () => {
  assert.equal(lineText([
    { str: 'hello', dir: 'ltr', x: 10, width: 25, size: 12 },
    { str: 'world', dir: 'ltr', x: 50, width: 25, size: 12 },
  ]), 'hello world');
});

test('sorts RTL runs right-to-left regardless of text-layer order', () => {
  const left = run('בא', 20);
  const right = run('דג', 60);
  assert.equal(lineText([left, right]), 'דג בא');
  assert.equal(lineText([right, left]), 'דג בא');
});

test('inserts a space between RTL runs with a visual gap', () => {
  const right = run('אא', 80);
  const left = run('בב', 50);
  assert.equal(lineText([left, right]), 'אא בב');
});

test('keeps tightly adjacent RTL runs joined', () => {
  const right = run('אא', 50 + 16.008);
  const left = run('בב', 50);
  assert.equal(lineText([left, right]), 'אאבב');
});

test('keeps embedded LTR phrases left-to-right inside an RTL line', () => {
  assert.equal(lineText([
    { str: 'hello', dir: 'ltr', x: 10, width: 25, size: 12 },
    { str: 'world', dir: 'ltr', x: 40, width: 25, size: 12 },
    run('שלום', 80),
    run('עולם', 110),
    run('טוב', 140),
  ]), 'טוב עולם שלום hello world');
});

test('reconstructs spaces from geometry instead of pinning whitespace items', () => {
  assert.equal(lineText([
    { str: 'אב', dir: 'rtl', x: 10, width: 13, size: 12 },
    { str: 'גד', dir: 'rtl', x: 23, width: 13, size: 12 },
    { str: ' ', dir: 'ltr', x: 36, width: 4, size: 12 },
    { str: 'הו', dir: 'rtl', x: 49, width: 13, size: 12 },
  ]), 'הו גדאב');
});

test('ignores whitespace items when choosing the line direction', () => {
  assert.equal(lineText([
    run('אב', 100),
    { str: ' ', dir: 'ltr', x: 80, width: 4, size: 12 },
    { str: ' ', dir: 'ltr', x: 60, width: 4, size: 12 },
    run('גד', 30),
  ]), 'אב גד');
});

test('orders an RTL phrase right-to-left inside an LTR line', () => {
  assert.equal(lineText([
    { str: 'Hello', dir: 'ltr', x: 10, width: 25, size: 12 },
    { str: 'brave', dir: 'ltr', x: 40, width: 25, size: 12 },
    { str: 'world', dir: 'ltr', x: 70, width: 25, size: 12 },
    run('עולם', 110),
    run('שלום', 135),
  ]), 'Hello brave world שלום עולם');
});

function makePdf(stream) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + '\nendstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += (i + 1) + ' 0 obj\n' + objects[i] + '\nendobj\n';
  }
  const xref = Buffer.byteLength(pdf);
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  pdf += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(pdf, 'latin1');
}

async function asyncTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ok  ' + name);
  } catch (error) {
    console.error('  FAIL ' + name);
    throw error;
  }
}

await asyncTest('does not flag a short real text layer as scanned', async () => {
  const buffer = makePdf('BT /F1 12 Tf 72 720 Td (Hello world) Tj ET');
  const result = await globalThis.SideSavantPDF.extract(
    buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
    { maxChars: 1000000 }
  );
  assert.equal(result.text.includes('Hello world'), true);
  assert.equal(result.scanned, false);
});

await asyncTest('still flags a page-number-only text layer as scanned', async () => {
  const buffer = makePdf('BT /F1 12 Tf 72 720 Td (1) Tj ET');
  const result = await globalThis.SideSavantPDF.extract(
    buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
    { maxChars: 1000000 }
  );
  assert.equal(result.scanned, true);
});

console.log('\n' + passed + ' PDF tests passed.');
