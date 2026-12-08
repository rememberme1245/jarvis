// The sidecar's stdin handler (sidekick.mjs) is one long else-if chain. A catch-all for a prefix (startsWith('voice'))
// takes every type with that prefix, so a branch for one of them further down never runs. Regression (0.2.14 to
// 0.2.16): voice_match, voice_sample, voice_card and voice_me sat below the voice catch-all; the helper's "model
// ready" was dropped and the voice card gave up after 60 s, so no voice sample was ever recorded. Run: npm test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = src.indexOf("createInterface({ input: process.stdin }).on('line'");
assert.ok(start > 0, 'found the stdin handler');
const handler = src.slice(start, src.indexOf('\n});', start));
const lines = handler.split('\n');

// Each catch-all's prefixes, and every exact type tested after it.
let checked = 0;
lines.forEach((line, i) => {
  for (const [, prefix] of line.matchAll(/m\.type\?\.startsWith\('([a-z_]+)'\)/g)) {
    const later = lines.slice(i + 1).flatMap((l) => [...l.matchAll(/m\.type === '([a-z_]+)'/g)].map((x) => x[1])).filter((t) => t.startsWith(prefix));
    assert.deepEqual(later, [], `never reached: ${later.join(', ')} come after the startsWith('${prefix}') catch-all`);
    checked++;
  }
});
assert.ok(checked >= 3, 'the voice, ob_ and chat_ catch-alls were checked');

// The voice match messages are handled, before the voice catch-all.
const at = (str) => handler.indexOf(str);
for (const t of ['voice_match', 'voice_sample', 'voice_card', 'voice_me']) {
  assert.ok(at(`m.type === '${t}'`) > 0, `${t} is handled`);
  assert.ok(at(`m.type === '${t}'`) < at("m.type?.startsWith('voice')"), `${t} comes before the voice catch-all`);
}
console.log('voice routing tests: passed');
