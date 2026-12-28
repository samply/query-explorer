// Lens AstTopLayer and AstBottomLayerValue (lens/src/types/ast.ts).
// Display labels come from criteria.js. Catalogue keys are not derivable from labels.
const attributes = new Map([
  ['Gender', 'gender'], ['Diagnosis', 'diagnosis'], ['Sample type', 'sample_kind'],
  ['Smoking status', 'smoking_status'], ['Fasting status', 'fasting_status'],
  ['Storage temperature', 'storage_temperature'],
]);
const numbers = new Map([
  ['Age', 'age'], ['Age at diagnosis', 'age_at_diagnosis'],
  ['Body weight', 'body_weight'], ['BMI', 'bmi'],
]);
const dates = new Map([
  ['Birth date', 'date-of-birth'], ['Date of diagnosis', 'date-of-diagnosis'],
  ['Sampling date', 'sampling_date'],
]);

// MIABIS codes with known BBMRI equivalents. Keep other codes as stored.
const aliases = new Map([
  ['sample_kind', new Map([['Plasma', 'blood-plasma'], ['Serum', 'blood-serum'], ['WholeBlood', 'whole-blood']])],
  ['storage_temperature', new Map([['RT', 'temperatureRoom'], ['LN', 'temperatureLN']])],
]);

function bound(key, text) {
  if (key === 'body_weight') text = text.replace(/ kg$/, '');
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : null;
}

function range(key, operator, values, date) {
  const convert = text => date ? (/^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null) : bound(key, text);
  const first = convert(values[0]);
  if (first === null) return null;
  if (operator === 'between') {
    const max = convert(values[1]);
    return max === null ? null : { min: first, max };
  }
  if (operator === 'is') return { min: first, max: first };
  if (operator === (date ? 'on or after' : 'at least')) return { min: first };
  if (operator === (date ? 'on or before' : 'at most')) return { max: first };
  // AgeInYears returns whole years. Exclusive continuous bounds cannot be
  // replaced by inclusive Lens bounds without changing the query.
  if (!date && (key === 'age' || key === 'age_at_diagnosis')) {
    if (operator === 'more than') return { min: Math.floor(first) + 1 };
    if (operator === 'less than') return { max: Math.ceil(first) - 1 };
  }
  return null;
}

function attribute({ attribute, operator, values }) {
  const key = attributes.get(attribute) ?? numbers.get(attribute) ?? dates.get(attribute);
  if (!key || !values.length) return null;
  if (attributes.has(attribute)) {
    if (operator !== 'is' && operator !== 'is not') return null;
    const codes = new Set(values.map(value => aliases.get(key)?.get(value) ?? value));
    const children = [...codes].map(value => ({ key, type: 'EQUALS', value }));
    const group = { key, operand: 'OR', children };
    return operator === 'is not' ? { operand: 'NOT', children: [group] } : group;
  }
  const value = range(key, operator, values, dates.has(attribute));
  return value && { key, operand: 'OR', children: [{ key, type: 'BETWEEN', value }] };
}

function translate(node) {
  if (node.type === 'attribute') return attribute(node);
  if (!['all', 'any', 'not'].includes(node.type)) return null;
  const children = node.children.map(translate);
  if (children.includes(null)) return null;
  // Multiple alternative ranges of the same attribute belong in one keyed OR.
  if (node.type === 'any') {
    const key = children[0]?.key;
    if (key && children.every(child => child.key === key)) {
      return { key, operand: 'OR', children: children.flatMap(child => child.children) };
    }
  }
  return { operand: { all: 'AND', any: 'OR', not: 'NOT' }[node.type], children };
}

// Keep the Lens query builder's OR -> AND -> keyed OR layers even for one value.
// Never export a partial query if any part of the population is unsupported.
export function toAst(criteria) {
  if (!criteria) return null;
  if (criteria.type === 'everyone') return { operand: 'OR', children: [] };
  const root = translate(criteria);
  if (!root) return null;
  const alternatives = root.operand === 'OR' && !root.key ? root.children : [root];
  return { operand: 'OR', children: alternatives.map(child =>
    child.operand === 'AND' ? child : { operand: 'AND', children: [child] }) };
}
