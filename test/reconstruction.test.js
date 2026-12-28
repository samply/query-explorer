import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseQuery } from '../src/ast.js';
import fixtures from './fixtures/queries.json' with { type: 'json' };

// Ignore optional group keys and terminology metadata when comparing trees.
function normalize({ operand, children, key, type, value }) {
  return children ? { operand, children: children.map(normalize) } : { key, type, value };
}

for (const [name, { population, ast }] of Object.entries(fixtures)) {
  test('reconstructs the original query ' + name, () => {
    const actual = parseQuery('context Patient\ndefine InInitialPopulation: ' + population).ast;
    assert.ok(actual);
    assert.deepEqual(normalize(actual), normalize(ast));
  });
}
