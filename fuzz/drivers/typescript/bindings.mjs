import { readFileSync } from 'node:fs';
import { deserialize, serialize } from '../../../kanonak-codec/typescript/dist/index.js';

/** The class whose fields every language's bindings declare. TypeScript declares it to `codec`, which reads its fields by this schema. */
const { schema, class: type } = JSON.parse(readFileSync(new URL('../../../kanonak-codec/vectors/codec-vectors-json-numbers.json', import.meta.url), 'utf8'));

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') return { value: canonical(value.value) };
  return String(value);
}

/** Whether a value has its field's shape, which TypeScript's compiler holds a generated class to, and `codec` takes any of. */
function shaped(field, value) {
  if (field === 'counts') return Array.isArray(value) && value.every((item) => !Array.isArray(item));
  if (field === 'amount') return value !== null && typeof value === 'object' && !Array.isArray(value) && !Array.isArray(value.value);
  return !Array.isArray(value);
}

/** A field's JSON read as its type, then its canonical text and the JSON it's written as; or `!` where the JSON or the type refuses it. */
export function bound(field, json, show) {
  let held;
  try {
    held = JSON.parse(`{"v":${json}}`).v;
  } catch (error) {
    if (error instanceof SyntaxError) return '!';
    throw error;
  }
  if (!shaped(field, held)) return '!';
  const node = deserialize({ $type: type, [field]: held }, schema);
  return show([canonical(node[field]), serialize(node, schema)[field]]);
}
