// Parse Focus CQL directly into Lens AstTopLayer and AstBottomLayerValue nodes.
// Unsupported expressions invalidate the whole AST so no filter is silently lost.
import { aliases, dateKeys, extensions, numericKeys, observations, paths, recordKeys } from './catalogue.js';

// Tokens examined before giving up, so that hostile or enormous CQL cannot stall the server.
const maxWork = 2_000_000;
// Definitions can reference each other repeatedly, which grows exponentially when expanded.
const maxExpansions = 1_000;
const pairs = { '(': ')', '[': ']', '{': '}' };
const literalString = String.raw`'(?:[^'\\]|\\.)*'`;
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
    if (!tokens.length) throw new Unsupported();
    if (['if', 'case'].includes(tokens[0].text)) throw new Unsupported();
    for (const operator of ['implies', 'xor']) {
      if (split(tokens, operator).length > 1) throw new Unsupported();
    }
    for (const operator of ['or', 'and']) {
      const parts = split(tokens, operator);
      if (parts.length > 1) {
        const restricting = operator === 'and' ? parts.filter(part => !this.isPatientLink(part, scope)) : parts;
        if (!restricting.length) return { operand: 'OR', children: [] };
        return group(operator.toUpperCase(), restricting.map(part => this.expression(part, scope, active)));
      }
    }
    if (tokens[0].text === 'not') return negate(this.expression(tokens.slice(1), scope, active));
    const reference = this.reference(tokens, active);
    if (reference) return this.expression(reference.tokens, scope, reference.active);
    return tokens[0].text === 'exists' ? this.exists(tokens.slice(1), scope, active) : this.comparison(tokens, scope);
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
      if (!where || !alias) throw new Unsupported();
      if (source.at(-1).text === 'extension') return this.extension(alias, where, scope, active);
      const base = this.path(join(source), scope);
      if (base !== 'Specimen.processing') throw new Unsupported();
      return this.expression(where, { ...scope, [alias]: { path: base } }, active);
    }

    const { resource, code } = this.retrieve(source);
    const inner = { path: resource };
    if (code && resource === 'Observation') {
      inner.value = observations.get(code);
      if (!inner.value) throw new Unsupported();
    } else if (code) {
      // Combining two restrictions on one record can change meaning if split
      // into independent Lens predicates.
      if (where) throw new Unsupported();
      if (resource === 'Condition') return selection('diagnosis', code);
      if (resource === 'Specimen') return selection('sample_kind', code);
      throw new Unsupported();
    }
    if (!where) throw new Unsupported();
    const condition = this.expression(where, alias ? { ...scope, [alias]: inner } : scope, active);
    if (resource === 'Patient') return condition;
    if (inner.value ? condition.key !== inner.value : !recordKeys.get(resource)?.has(condition.key)) throw new Unsupported();
    return condition;
  }

  extension(alias, where, scope, active) {
    const parts = split(stripParens(where), 'and');
    const url = new RegExp(`^${alias} \\. url = (${literalString})$`).exec(join(stripParens(parts[0])));
    if (!url) throw new Unsupported();
    const key = extensions.get(unquote(url[1]));
    if (!key || parts.length !== 2) throw new Unsupported();
    const inner = { ...scope, [alias]: { path: 'extension', value: key } };
    const condition = this.expression(parts[1], inner, active);
    if (condition.key !== key) throw new Unsupported();
    return condition;
  }

  retrieve(tokens) {
    const text = join(tokens);
    const match = new RegExp(String.raw`^\[ (\w+)(?: : (?:Code (${literalString}) from \S+|(?:code in |code ~ )?("[^"]*"|\w+)))? \]$`).exec(text);
    if (!match) throw new Unsupported();
    const [, resource, literal, name] = match;
    if (literal) return { resource, code: unquote(literal) };
    if (!name) return { resource };
    const code = this.codes.get(unquote(name));
    if (!code) throw new Unsupported();
    return { resource, code };
  }

  comparison(tokens, scope) {
    if (join(tokens) === 'true') return { operand: 'OR', children: [] };
    for (const i of topLevel(tokens)) {
      const operator = tokens[i].text;
      if (!['between', '=', '~', 'contains', '!=', '!~', '<', '>', '<=', '>='].includes(operator)) continue;
      const key = this.operand(join(tokens.slice(0, i)), scope);
      const right = tokens.slice(i + 1);
      const values = operator === 'between' ? split(right, 'and') : [right];
      if (operator === 'between' && values.length !== 2) throw new Unsupported();
      const literals = values.map(part => this.literal(join(part)));
      if (numericKeys.has(key) || dateKeys.has(key)) return range(key, operator, literals);
      if (!['=', '~', 'contains', '!=', '!~'].includes(operator)) throw new Unsupported();
      const node = selection(key, literals[0]);
      return operator.startsWith('!') ? negate(node) : node;
    }
    throw new Unsupported();
  }

  literal(text) {
    const name = /^("[^"]*"|\w+)$/.test(text) && this.defines.get(unquote(text));
    if (name && name.length === 1 && /^['@\d]/.test(name[0].text)) text = name[0].text;
    let match = /^Ceiling \( (- )?(\d+(?:\.\d+)?) \)$/.exec(text);
    if (match) return String(Math.ceil((match[1] ? -1 : 1) * Number(match[2])));
    if ((match = /^@(.+)$/.exec(text))) return match[1];
    if ((match = new RegExp(`^(- )?(\\d[\\d.]*)(?: (${literalString}))?$`).exec(text))) {
      return (match[1] ? '-' : '') + match[2] + (match[3] ? ' ' + unquote(match[3]) : '');
    }
    if ((match = new RegExp(`^(?:Code )?(${literalString})(?: from \\S+)?$`).exec(text))) return unquote(match[1]);
    throw new Unsupported();
  }

  operand(text, scope) {
    if (text === 'AgeInYears ( )') return 'age';
    const age = /^AgeInYearsAt \( (.+) \)$/.exec(text);
    if (age && this.operand(age[1], scope) === 'date-of-diagnosis') return 'age_at_diagnosis';
    const defined = /^("[^"]*"|\w+)$/.test(text) && this.defines.get(unquote(text));
    if (defined && /^\w+( \. \w+)+$/.test(join(defined))) text = join(defined);
    text = text.replace(/^FHIRHelpers \. ToDateTime \( (.+) \)$/, '$1').replace(/ as FHIR \. dateTime$/, '')
      .replace(/^\( ([\w .]+) as (?:FHIR \. )?\w+ \)/, '$1');
    if (/ \. coding \. where \( system = 'http:\/\/hl7\.org\/fhir\/sid\/icd-10' \) \. code$/.test(text)) return 'diagnosis';
    text = text.replace(new RegExp(` \\. coding \\. where \\( system = ${literalString} \\)`), '')
      .replace(/ \. coding\b/, '').replace(/^(.+ \. (?:value|type|code|fastingStatus)) \. code$/, '$1');
    const extension = new RegExp(`^\\w+ \\. extension \\. where \\( url = (${literalString}) \\) \\. value$`).exec(text);
    if (extension) return extensions.get(unquote(extension[1]));
    const value = /^(\w+) \. value$/.exec(text);
    if (value && Object.hasOwn(scope, value[1]) && scope[value[1]].value) return scope[value[1]].value;
    const path = this.path(text, scope);
    return paths.get(path);
  }

  path(text, scope) {
    if (!/^\w+( \. \w+)+$/.test(text)) throw new Unsupported();
    const [root, ...rest] = text.split(' . ');
    if (root !== 'Patient' && !Object.hasOwn(scope, root)) throw new Unsupported();
    return [Object.hasOwn(scope, root) ? scope[root].path : root, ...rest].join('.');
  }
}

function selection(key, code) {
  if (!key) throw new Unsupported();
  const value = aliases.get(key)?.get(code) ?? code;
  return { key, operand: 'OR', children: [{ key, type: 'EQUALS', value }] };
}

function range(key, operator, literals) {
  const [first, last] = literals.map(text => {
    if (dateKeys.has(key)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(Date.parse(text)) ||
          !new Date(text).toISOString().startsWith(text)) throw new Unsupported();
      return text;
    }
    if (key === 'body_weight') text = text.replace(/ kg$/, '');
    if (!/^-?\d+(?:\.\d+)?$/.test(text) || Math.abs(Number(text)) > Number.MAX_SAFE_INTEGER) throw new Unsupported();
    return Number(text);
  });
  let value;
  if (operator === 'between') value = { min: first, max: last };
  else if (operator === '=' || operator === '~') value = { min: first, max: first };
  else if (operator === '>=') value = { min: first };
  else if (operator === '<=') value = { max: first };
  else if (key === 'age' || key === 'age_at_diagnosis') {
    // AgeInYears is integral. Lens only supports inclusive bounds.
    if (operator === '>') value = { min: Math.floor(first) + 1 };
    if (operator === '<') value = { max: Math.ceil(first) - 1 };
  }
  if (!value) throw new Unsupported();
  return { key, operand: 'OR', children: [{ key, type: 'BETWEEN', value }] };
}

function negate(node) {
  if (!node.children.length) throw new Unsupported();
  return { operand: 'NOT', children: [node] };
}

// Collapse duplicate code-system alternatives and gather values by key inside OR.
// Never merge independent AND conditions into a single list of alternatives.
function group(operand, nodes) {
  const children = [];
  const seen = new Set();
  const byKey = new Map();
  for (const node of nodes.flatMap(n => !n.key && n.operand === operand && n.children.length ? n.children : [n])) {
    if (!node.children.length) {
      if (operand === 'OR') return node;
      continue;
    }
    if (operand === 'OR' && node.key) {
      if (!byKey.has(node.key)) {
        const group = { key: node.key, operand, children: [] };
        byKey.set(node.key, group);
        children.push(group);
      }
      for (const leaf of node.children) {
        const id = JSON.stringify(leaf);
        if (!seen.has(id)) byKey.get(node.key).children.push(leaf);
        seen.add(id);
      }
    } else {
      const id = JSON.stringify(node);
      if (!seen.has(id)) children.push(node);
      seen.add(id);
    }
  }
  if (!children.length) return { operand: 'OR', children: [] };
  return children.length === 1 ? children[0] : { operand, children };
}

export function parseAst(cql) {
  try {
    const parser = new Parser(cql);
    const population = parser.defines.get('InInitialPopulation');
    if (!population) return null;
    const root = parser.expression(population, {}, ['InInitialPopulation']);
    // Lens always wraps alternatives in OR and each query in AND, even for one value.
    const alternatives = root.operand === 'OR' && !root.key ? root.children : [root];
    return { operand: 'OR', children: alternatives.map(child =>
      child.operand === 'AND' ? child : { operand: 'AND', children: [child] }) };
  } catch (error) {
    if (error instanceof Unsupported || error instanceof RangeError) return null;
    throw error;
  }
}
