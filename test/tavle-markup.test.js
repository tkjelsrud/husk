import test from 'node:test';
import assert from 'node:assert/strict';

import { parseMarkup, serializeMarkup, stripMarkup } from '../js/lib/tavle-markup.js';

const plain = (text) => ({ text, bold: false, underline: false, strike: false });

test('plain text parses to one plain run per line', () => {
  assert.deepEqual(parseMarkup('hei\nverden'), [
    { heading: false, runs: [plain('hei')] },
    { heading: false, runs: [plain('verden')] },
  ]);
});

test('bold can cover a single word', () => {
  const [line] = parseMarkup('kjøp **melk** i dag');
  assert.deepEqual(line.runs.map((r) => [r.text, r.bold]), [['kjøp ', false], ['melk', true], [' i dag', false]]);
});

test('heading prefix marks the line', () => {
  const lines = parseMarkup('# Handleliste\nmelk');
  assert.equal(lines[0].heading, true);
  assert.equal(lines[0].runs[0].text, 'Handleliste');
  assert.equal(lines[1].heading, false);
});

test('nested marks combine formats', () => {
  const [line] = parseMarkup('**fet ++og understrek++**');
  assert.deepEqual(line.runs, [
    { text: 'fet ', bold: true, underline: false, strike: false },
    { text: 'og understrek', bold: true, underline: true, strike: false },
  ]);
});

test('unclosed or spaced marks stay literal', () => {
  for (const text of ['5 ** 3', '**ikke lukket', 'a ++ b ++ c', 'C++ er gøy']) {
    assert.equal(stripMarkup(text), text, text);
  }
});

test('marks never span lines', () => {
  assert.equal(stripMarkup('**a\nb**'), '**a\nb**');
});

test('serialize keeps marks hugging words', () => {
  const text = serializeMarkup([{ heading: false, runs: [
    { text: 'kjøp ', bold: true, underline: false, strike: false },
    plain('melk'),
  ] }]);
  assert.equal(text, '**kjøp** melk');
});

test('serialize overlapping formats round-trips', () => {
  const lines = [{ heading: true, runs: [
    { text: 'a', bold: true, underline: false, strike: false },
    { text: 'b', bold: true, underline: true, strike: false },
    { text: 'c', bold: false, underline: true, strike: true },
    plain(' slutt'),
  ] }];
  const text = serializeMarkup(lines);
  assert.equal(text, '# **a++b++**++~~c~~++ slutt');
  assert.deepEqual(parseMarkup(text), lines);
});

test('round trip of typical notes is stable', () => {
  for (const text of ['hei', '# Tittel\n\n**fet** og ~~borte~~\n++viktig++', 'linje 1\n\nlinje 3']) {
    assert.equal(serializeMarkup(parseMarkup(text)), text, text);
  }
});

test('serialize drops trailing empty lines', () => {
  assert.equal(serializeMarkup([{ heading: false, runs: [plain('a')] }, { heading: false, runs: [] }]), 'a');
});
