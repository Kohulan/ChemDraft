import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('handoff guides describe the same consent rule', () => {
  for (const file of ['packages/plugin-api/README.md', 'docs/plugin-architecture/AUTHORING.md', 'docs/plugin-architecture/shared-assistant-tools.md']) {
    const text = readFileSync(file, 'utf8').replace(/\s+/gu, ' ');
    assert.match(text, /Build\/Send confirmation and the candidate-list confirmation/);
    assert.match(text, /unchecked-by-default \*\*Remember this decision\*\*/);
    assert.match(text, /unchecked answer asks again next time/);
    assert.match(text, /checked approval or refusal is lasting, covers menu and assistant runs/);
    assert.match(text, /revocable under \*\*App handoff consents\*\* in the Plugin Manager/);
    assert.match(text, /remembered approval still shows a warnings-only Continue\/Cancel/);
  }
});

test('authoring guide documents the shared companion pattern grammar', () => {
  const text = readFileSync('docs/plugin-architecture/AUTHORING.md', 'utf8');
  assert.match(text, /### Companion parameter pattern grammar/);
  for (const rule of ['Printable ASCII only', 'No `\\d`, `\\w`, `\\s`, `\\b`', 'never empty', 'ascending ranges', 'optionally lazy', 'expanded size of at most 1000']) {
    assert.ok(text.includes(rule), `Missing grammar rule: ${rule}`);
  }
});
