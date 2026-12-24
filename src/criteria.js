// Translates the InInitialPopulation definition of a CQL library into a tree of search criteria:
//   { type: 'all' | 'any' | 'not', children }
//   { type: 'attribute', attribute, operator, values, unit? }
//   { type: 'record', record, children }   a record exists that meets all the children
//   { type: 'everyone' }
//   { type: 'unknown', cql }               not understood, so the source is passed through
// This is not a full CQL parser. It covers the templates Focus generates and simple handwritten checks.

// Tokens examined before giving up, so that hostile or enormous CQL cannot stall the server.
const maxWork = 2_000_000;
// Definitions can reference each other repeatedly, which grows exponentially when expanded.
const maxExpansions = 1_000;
const pairs = { '(': ')', '[': ']', '{': '}' };
const literalString = String.raw`'(?:[^'\\]|\\.)*'`;
const comparisons = {
  '=': 'is', '~': 'is', contains: 'is', '!=': 'is not', '!~': 'is not',
  '<': 'less than', '>': 'more than', '<=': 'at most', '>=': 'at least',
};
const dateComparisons = { '<': 'before', '>': 'after', '<=': 'on or before', '>=': 'on or after' };
const records = { Condition: 'Diagnosis', Specimen: 'Sample', Observation: 'Observation' };
const codeLabels = { Condition: 'Diagnosis', Specimen: 'Sample type' };
const observations = { '29463-7': 'Body weight', '39156-5': 'BMI', '72166-2': 'Smoking status' };
const paths = {
  'Patient.gender': 'Gender',
  'Patient.birthDate': 'Birth date',
  'Patient.identifier': 'Patient identifier',
  'Condition.code': 'Diagnosis',
  'Condition.onset': 'Date of diagnosis',
  'Observation.effective': 'Date of diagnosis',
  'Specimen.type': 'Sample type',
  'Specimen.collection.collected': 'Sampling date',
  'Specimen.collection.fastingStatus': 'Fasting status',
};

class Unsupported extends Error {}

function tokenize(source) {
  const pattern = /(\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"|@[\dT:.Z+-]+|\d+(?:\.\d+)?|[A-Za-z_]\w*|<=|>=|!=|!~|[^\s])/gy;
  const tokens = [];
  const open = [];
  for (const match of source.matchAll(pattern)) {
    if (match[1] !== undefined) continue;
    const token = { text: match[2], start: match.index, end: match.index + match[2].length, index: tokens.length };
    if (pairs[token.text]) open.push(token);
    else if (Object.values(pairs).includes(token.text)) {
      const start = open.pop();
      if (!start || pairs[start.text] !== token.text) throw new Unsupported();
      start.close = token.index;
    }
    tokens.push(token);
  }
  if (open.length) throw new Unsupported();
  return tokens;
}

const isName = token => /^["A-Za-z_]/.test(token?.text ?? '');
const unescape = text => text.replace(/\\(u[\dA-Fa-f]{4}|[\s\S])/g, (_, code) =>
  code.length === 5 ? String.fromCharCode(parseInt(code.slice(1), 16)) : { n: '\n', r: '\r', t: '\t', f: '\f' }[code] ?? code);
const unquote = text => /^['"]/.test(text) ? unescape(text.slice(1, -1)) : text;
const join = tokens => tokens.map(token => token.text).join(' ');

// "https://.../miabis-sample-storage-temperature-extension" becomes "Storage temperature".
function urlLabel(url) {
  const words = url.split('/').pop().replace(/^miabis-(sample-)?/, '').replace(/-extension$/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : url;
}

function stripParens(tokens) {
  let from = 0;
  let to = tokens.length;
  while (to - from > 1 && tokens[from].text === '(' && tokens[from].close === tokens[to - 1].index) { from++; to--; }
  return from ? tokens.slice(from, to) : tokens;
}

// Positions of tokens outside any brackets.
function* topLevel(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    yield i;
    if (tokens[i].close !== undefined) i = tokens[i].close - tokens[0].index;
  }
}

function split(tokens, operator) {
  const parts = [];
  let start = 0;
  let between = false;
  for (const i of topLevel(tokens)) {
    const { text } = tokens[i];
    if (text === 'between') between = true;
    else if (text === 'and' && between) between = false;
    else if (text === operator) { parts.push(tokens.slice(start, i)); start = i + 1; }
    // A query's where clause extends as far as possible, so later operators belong to it.
    else if (text === 'where' && tokens[i - 1]?.text !== '.') break;
  }
  parts.push(tokens.slice(start));
  return parts;
}

class Parser {
  constructor(source) {
    this.source = source;
    this.defines = new Map();
    this.codes = new Map();
    this.work = 0;
    this.expansions = 0;
    const tokens = tokenize(source);
    const starts = [...tokens.keys()].filter(i => ['define', 'context', 'code', 'codesystem'].includes(tokens[i].text) &&
      isName(tokens[i + 1]) && (tokens[i].text !== 'code' || tokens[i + 2]?.text === ':'));
    starts.forEach((start, n) => {
      const statement = tokens.slice(start, starts[n + 1]);
      if (statement[2]?.text !== ':') return;
      const name = unquote(statement[1].text);
      // Slices are parsed relative to their first token, so brackets stay matched.
      if (statement[0].text === 'define') this.defines.set(name, statement.slice(3));
      if (statement[0].text === 'code' && /^'/.test(statement[3]?.text)) this.codes.set(name, unquote(statement[3].text));
    });
  }

  spend(tokens) {
    this.work += tokens.length + 1;
    if (this.work > maxWork) throw new RangeError('CQL is too complex');
  }

  unknown(tokens) {
    return { type: 'unknown', cql: tokens.length ? this.source.slice(tokens[0].start, tokens.at(-1).end) : '(empty)' };
  }

  reference(tokens, active) {
    if (tokens.length !== 1 || !isName(tokens[0])) return null;
    const name = unquote(tokens[0].text);
    if (!this.defines.has(name) || active.includes(name)) return null;
    if (++this.expansions > maxExpansions) throw new RangeError('CQL is too complex');
    return { tokens: this.defines.get(name), active: [...active, name] };
  }

  // `scope` maps query aliases to what they stand for; `active` lists the definitions being expanded.
  expression(input, scope = {}, active = []) {
    this.spend(input);
    const tokens = stripParens(input);
    if (!tokens.length) return this.unknown(input);
    if (['if', 'case'].includes(tokens[0].text)) return this.unknown(tokens);
    for (const operator of ['implies', 'xor']) {
      if (split(tokens, operator).length > 1) return this.unknown(tokens);
    }
    for (const [operator, type] of [['or', 'any'], ['and', 'all']]) {
      const parts = split(tokens, operator);
      if (parts.length > 1) {
        const restricting = type === 'all' ? parts.filter(part => !this.isPatientLink(part, scope)) : parts;
        if (!restricting.length) return { type: 'everyone' };
        return group(type, restricting.map(part => this.expression(part, scope, active)));
      }
    }
    if (tokens[0].text === 'not') return negate(this.expression(tokens.slice(1), scope, active));
    const reference = this.reference(tokens, active);
    if (reference) return this.expression(reference.tokens, scope, reference.active);
    try {
      return tokens[0].text === 'exists' ? this.exists(tokens.slice(1), scope, active) : this.comparison(tokens, scope);
    } catch (error) {
      if (error instanceof Unsupported) return this.unknown(tokens);
      throw error;
    }
  }

  // In the Patient context every record already belongs to the patient, so this restricts nothing.
  isPatientLink(tokens, scope) {
    const match = /^(\w+) \. subject \. reference = 'Patient\/' \+ Patient \. id$/.exec(join(stripParens(tokens)));
    return Boolean(match && Object.hasOwn(scope, match[1]));
  }

  exists(input, scope, active) {
    this.spend(input);
    let tokens = stripParens(input);
    const reference = this.reference(tokens, active);
    if (reference) return this.exists(reference.tokens, scope, reference.active);
    if (tokens[0]?.text === 'from') tokens = tokens.slice(1);
    if (!tokens.length) throw new Unsupported();

    let end = 1;
    if (tokens[0].text === '[') end = tokens[0].close - tokens[0].index + 1;
    else while (tokens[end]?.text === '.' && isName(tokens[end + 1])) end += 2;
    const source = tokens.slice(0, end);
    const alias = isName(tokens[end]) && tokens[end].text !== 'where' ? tokens[end++].text : null;
    const where = tokens[end]?.text === 'where' ? tokens.slice(end + 1) : null;
    if (end < tokens.length && !where || where && !where.length) throw new Unsupported();

    if (source[0].text !== '[') {
      if (!where) return attribute(this.operand(join(source), scope).label, 'is present');
      if (!alias) throw new Unsupported();
      if (source.at(-1).text === 'extension') return this.extension(alias, where, scope, active);
      const base = this.path(join(source), scope);
      return this.record(base, [this.expression(where, { ...scope, [alias]: { path: base } }, active)]);
    }

    const { resource, code } = this.retrieve(source);
    const inner = { path: resource };
    const children = [];
    if (code && resource === 'Observation') inner.value = observations[code] ?? 'Observation ' + code;
    else if (code) children.push(attribute(codeLabels[resource] ?? resource + ' code', 'is', [code]));
    if (where && !this.isPatientLink(where, { ...scope, ...alias && { [alias]: inner } })) {
      const condition = this.expression(where, alias ? { ...scope, [alias]: inner } : scope, active);
      // [Patient] in the Patient context is the patient itself.
      if (resource === 'Patient' && !code) return condition;
      children.push(condition);
    }
    return this.record(inner.value ?? records[resource] ?? resource, children);
  }

  // A record holding a single positive attribute reads better as just that attribute. Missing or
  // excluded values keep the wrapper, since they apply to one of possibly many records.
  record(record, children) {
    const merged = children.length > 1 ? group('all', children) : children[0];
    const leaves = merged?.type === 'attribute' ? [merged] : merged?.children ?? [];
    if (leaves.length && ['attribute', 'all', 'any'].includes(merged.type) &&
        leaves.every(leaf => leaf.type === 'attribute' && leaf.attribute === leaves[0].attribute &&
          !['is missing', 'is not'].includes(leaf.operator))) return merged;
    return { type: 'record', record, children: merged ? merged.type === 'all' ? merged.children : [merged] : [] };
  }

  extension(alias, where, scope, active) {
    const parts = split(stripParens(where), 'and');
    const url = new RegExp(`^${alias} \\. url = (${literalString})$`).exec(join(stripParens(parts[0])));
    if (!url) throw new Unsupported();
    const label = urlLabel(unquote(url[1]));
    if (parts.length === 1) return attribute(label, 'is present');
    const inner = { ...scope, [alias]: { path: 'extension', value: label } };
    return group('all', parts.slice(1).map(part => this.expression(part, inner, active)));
  }

  retrieve(tokens) {
    const text = join(tokens);
    const match = new RegExp(String.raw`^\[ (\w+)(?: : (?:Code (${literalString}) from \S+|(?:code in |code ~ )?("[^"]*"|\w+)))? \]$`).exec(text);
    if (!match) throw new Unsupported();
    const [, resource, literal, name] = match;
    if (literal) return { resource, code: unquote(literal) };
    if (!name) return { resource };
    const label = unquote(name);
    return { resource, code: this.codes.has(label) ? `${this.codes.get(label)} (${label})` : label };
  }

  comparison(tokens, scope) {
    const text = join(tokens);
    if (text === 'true') return { type: 'everyone' };
    const present = /^(.+) \. exists \( \)$/.exec(text);
    if (present) return attribute(this.operand(present[1], scope).label, 'is present');
    for (const i of topLevel(tokens)) {
      const operator = tokens[i].text;
      const left = tokens.slice(0, i);
      const right = tokens.slice(i + 1);
      if (operator === 'is' && ['null', 'not null'].includes(join(right))) {
        return attribute(this.operand(join(left), scope).label, right.length === 1 ? 'is missing' : 'is present');
      }
      if (operator === 'between') {
        const middle = right.findIndex(token => token.text === 'and');
        const { label, unit } = this.operand(join(left), scope);
        const values = [right.slice(0, middle), right.slice(middle + 1)].map(part => this.literal(join(part)).value);
        return attribute(label, 'between', values, unit);
      }
      if (Object.hasOwn(comparisons, operator)) {
        const { label, unit } = this.operand(join(left), scope);
        const { value, date } = this.literal(join(right));
        return attribute(label, date && dateComparisons[operator] || comparisons[operator], [value], unit);
      }
    }
    throw new Unsupported();
  }

  literal(text) {
    const name = /^("[^"]*"|\w+)$/.test(text) && this.defines.get(unquote(text));
    if (name && name.length === 1 && /^['@\d]/.test(name[0].text)) text = name[0].text;
    let match = /^Ceiling \( (.+) \)$/.exec(text);
    if (match) text = match[1];
    if ((match = /^@(.+)$/.exec(text))) return { value: match[1], date: true };
    if ((match = new RegExp(`^(- )?(\\d[\\d.]*)(?: (${literalString}))?$`).exec(text))) {
      return { value: (match[1] ? '-' : '') + match[2] + (match[3] ? ' ' + unquote(match[3]) : '') };
    }
    if ((match = new RegExp(`^(?:Code )?(${literalString})(?: from \\S+)?$`).exec(text))) return { value: unquote(match[1]) };
    throw new Unsupported();
  }

  operand(text, scope) {
    if (text === 'AgeInYears ( )') return { label: 'Age', unit: 'years' };
    const age = /^AgeInYearsAt \( (.+) \)$/.exec(text);
    if (age) {
      const { label } = this.operand(age[1], scope);
      return { label: label === 'Date of diagnosis' ? 'Age at diagnosis' : `Age at "${label}"`, unit: 'years' };
    }
    const defined = /^("[^"]*"|\w+)$/.test(text) && this.defines.get(unquote(text));
    if (defined && /^\w+( \. \w+)+$/.test(join(defined))) text = join(defined);
    text = text.replace(/^FHIRHelpers \. ToDateTime \( (.+) \)$/, '$1').replace(/ as FHIR \. dateTime$/, '')
      .replace(/^\( ([\w .]+) as (?:FHIR \. )?\w+ \)/, '$1');
    if (/ \. coding \. where \( system = 'http:\/\/hl7\.org\/fhir\/sid\/icd-10' \) \. code$/.test(text)) return { label: 'Diagnosis' };
    text = text.replace(new RegExp(` \\. coding \\. where \\( system = ${literalString} \\)`), '')
      .replace(/ \. coding\b/, '').replace(/^(.+ \. (?:value|type|code|fastingStatus)) \. code$/, '$1');
    const extension = new RegExp(`^\\w+ \\. extension \\. where \\( url = (${literalString}) \\) \\. value$`).exec(text);
    if (extension) return { label: urlLabel(unquote(extension[1])) };
    const value = /^(\w+) \. value$/.exec(text);
    if (value && Object.hasOwn(scope, value[1]) && scope[value[1]].value) return { label: scope[value[1]].value };
    const path = this.path(text, scope);
    return { label: paths[path] ?? path };
  }

  path(text, scope) {
    if (!/^\w+( \. \w+)+$/.test(text)) throw new Unsupported();
    const [root, ...rest] = text.split(' . ');
    if (root !== 'Patient' && !Object.hasOwn(scope, root)) throw new Unsupported();
    return [Object.hasOwn(scope, root) ? scope[root].path : root, ...rest].join('.');
  }
}

function attribute(name, operator, values = [], unit) {
  return { type: 'attribute', attribute: name, operator, values, ...unit && { unit } };
}

function negate(node) {
  const opposite = { 'is present': 'is missing', 'is missing': 'is present' }[node.operator];
  if (opposite) return { ...node, operator: opposite };
  return { type: 'not', children: [node] };
}

// Flattens nested groups of the same type, drops repeats, and gathers alternative values of one
// attribute: Focus asks for every diagnosis once per ICD-10 code system.
function group(type, nodes) {
  const children = [];
  const seen = new Set();
  const byAttribute = new Map();
  for (const node of nodes.flatMap(child => child.type === type ? child.children : [child])) {
    if (type === 'any' && node.type === 'attribute' && node.operator === 'is') {
      const existing = byAttribute.get(node.attribute);
      if (existing) {
        for (const value of node.values) existing.add(value);
        continue;
      }
      const values = new Set(node.values);
      byAttribute.set(node.attribute, values);
      children.push({ ...node, values });
      continue;
    }
    const key = JSON.stringify(node);
    if (!seen.has(key)) children.push(node);
    seen.add(key);
  }
  const merged = children.map(node => node.values instanceof Set ? { ...node, values: [...node.values] } : node);
  return merged.length === 1 ? merged[0] : { type, children: merged };
}

// The criteria tree, or null if the CQL has no InInitialPopulation definition.
export function parseCriteria(cql) {
  try {
    const parser = new Parser(cql);
    const population = parser.defines.get('InInitialPopulation');
    return population ? parser.expression(population, {}, ['InInitialPopulation']) : null;
  } catch (error) {
    // Unbalanced brackets, or nesting too deep or too large to translate.
    if (error instanceof Unsupported || error instanceof RangeError) {
      return { type: 'unknown', cql: 'The search criteria could not be interpreted. See the full CQL.' };
    }
    throw error;
  }
}
