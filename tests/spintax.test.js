import test from 'node:test';
import assert from 'node:assert/strict';
import { renderSpintax, pickTemplate } from '../src/core/spintax.js';

test('renderSpintax expands nested and sequential choices deterministically', () => {
  assert.equal(renderSpintax('{Chào|Xin chào} {bạn|{anh|chị}}', () => 0.99), 'Xin chào chị');
  assert.equal(renderSpintax('Không có spintax'), 'Không có spintax');
});

test('pickTemplate avoids repeating lastUsedId when multiple enabled templates exist', () => {
  const list = [
    { id: 't1', text: 'A', enabled: true },
    { id: 't2', text: 'B', enabled: true },
    { id: 't3', text: 'C', enabled: false },
  ];
  const picked = pickTemplate(list, 't1', () => 0);
  assert.deepEqual(picked, { id: 't2', renderedText: 'B' });
  assert.equal(pickTemplate([{ id: 't1', text: 'A', enabled: true }], 't1').id, 't1');
  assert.equal(pickTemplate([{ id: 't1', text: 'A', enabled: false }], null), null);
});
