import { Canonical, DATATYPES, encode } from './canonical.mjs';

const XSD = 'kanonak.org/core-xsd';
const SHOP = 'example.com/shop';

const datatype = (predicate, type) => ({ predicate, kind: 'datatype', datatype: type });
const object = (predicate, range) => ({ predicate, kind: 'object', ...(range && { range }) });

/** Names every JavaScript object, or some other language's, already has a member of. */
const INHERITED = ['constructor', 'toString', '__proto__', 'hashCode', 'items'];

function thing(version) {
  const own = (name) => `${SHOP}@${version}/${name}`;
  return {
    ...Object.fromEntries(DATATYPES.map((name, at) => [name, datatype(own(name), `${XSD}${at % 3 === 0 ? '@1.0.0' : ''}/${name}`)])),
    ...Object.fromEntries(INHERITED.map((name) => [name, datatype(own(name), `${XSD}/string`)])),
    ['__proto__']: datatype(own('__proto__'), `${XSD}/string`),
    langString: datatype(own('langString'), 'kanonak.org/core-rdf/langString'),
    metre: datatype(own('metre'), 'example.com/units@1.0.0/metre'),
    'example.com/style/string': datatype('example.com/style@1.0.0/string', `${XSD}/string`),
    part: object(own('part'), `${SHOP}@1.2.0/Part`),
    olderPart: object(own('olderPart'), `${SHOP}@1.0.0/Part`),
    anything: object(own('anything')),
    elsewhere: object(own('elsewhere'), 'example.com/depot@1.0.0/Shelf'),
    colour: object(own('colour'), `${SHOP}@1.2.0/Colour`),
  };
}

function part(version) {
  const own = (name) => `${SHOP}@${version}/${name}`;
  return {
    label: datatype(own('label'), `${XSD}/string`),
    count: datatype(own('count'), `${XSD}/integer`),
    size: datatype(own('size'), `${XSD}/int`),
    weight: datatype(own('weight'), `${XSD}/decimal`),
    part: object(own('part'), `${SHOP}@${version}/Part`),
  };
}

const classes = (all) => Object.fromEntries(all.map(([typeUri, props, ancestors]) => [typeUri, { typeUri, props, ...(ancestors && { ancestors }) }]));
const members = (typeUri, all) => [typeUri, { typeUri, members: all }];

/** The one schema every node is read by: a class at three versions, one below 1.0.0, subclasses, and two enumerations. */
export const SCHEMA = {
  typePredicate: 'kanonak.org/core-rdf@1.1.0/type',
  labelPredicate: 'kanonak.org/core-rdf@1.1.0/label',
  packageTypeUri: 'kanonak.org/core-kanonak@1.0.0/Package',
  classes: classes([
    [`${SHOP}@1.2.0/Thing`, thing('1.2.0')],
    [`${SHOP}@1.1.0/Part`, part('1.1.0')],
    [`${SHOP}@1.2.0/Part`, part('1.2.0')],
    [`${SHOP}@2.0.0/Part`, part('2.0.0')],
    [`${SHOP}@1.2.0/Spare`, part('1.2.0'), [`${SHOP}@1.2.0/Part`]],
    [`${SHOP}@1.2.0/Bolt`, part('1.2.0'), [`${SHOP}@1.2.0/Spare`, `${SHOP}@1.2.0/Part`, `${SHOP}@1.2.0/Thing`]],
    ['example.com/early@0.3.1/Part', part('1.2.0')],
  ]),
  enums: Object.fromEntries([
    members(`${SHOP}@1.1.0/Colour`, { [`${SHOP}@1.1.0/red`]: { label: 'Red, once' }, [`${SHOP}@1.1.0/blue`]: { label: 'Blue' } }),
    members(`${SHOP}@1.2.0/Colour`, { [`${SHOP}@1.2.0/red`]: { label: 'Red' }, [`${SHOP}@1.2.0/green`]: {} }),
  ]),
};

/** A JSON number by its own text, since `5`, `5.0` and `5e0` may be told apart. */
class NumberText {
  constructor(text) { this.text = text; }
}

/** A JSON value in tokens. A map's fields keep the order they were made in. */
export function tokens(value) {
  if (value === null) return ['z'];
  if (value === true) return ['t'];
  if (value === false) return ['f'];
  if (typeof value === 'string') return [encode(value)];
  if (value instanceof NumberText) return ['j' + encode(value.text).slice(1)];
  if (Array.isArray(value)) return ['l', value.length, ...value.flatMap(tokens)];
  return ['o', value.size, ...[...value].flatMap(([name, held]) => [encode(name), ...tokens(held)])];
}

const CARRIER = { long: 'integer', normalizedString: 'string', token: 'string', langString: 'string' };
const BOUNDS = [0n, 1n, 2n ** 7n, 2n ** 8n, 2n ** 15n, 2n ** 16n, 2n ** 31n, 2n ** 32n, 2n ** 53n, 2n ** 63n, 2n ** 64n];

export class Codec {
  constructor(seed) {
    this.canonical = new Canonical(seed);
    this.random = this.canonical.random;
  }

  /** An integer near where some datatype's range ends, as often as any other. */
  integer() {
    const r = this.random;
    if (r.chance(0.5)) return this.canonical.integer();
    return String(r.pick(BOUNDS) * r.pick([1n, -1n]) + BigInt(r.int(-2, 2)));
  }

  /** A number every language's own JSON reader holds exactly, written in any of JSON's ways. */
  number() {
    const r = this.random;
    const whole = r.pick([() => r.int(0, 9), () => r.pick([127, 128, 129, 255, 256, 32768, 65535, 65536, 2147483647, 2147483648, 4294967295, 4294967296]), () => r.int(0, 2 ** 31)])();
    const digits = r.pick([
      () => String(whole), () => String(whole), () => `${whole}.0`, () => `${r.int(1, 9)}e${r.int(0, 9)}`, () => `${r.int(1, 9)}E+${r.int(0, 9)}`,
      () => `${r.int(0, 999)}.${r.int(0, 999)}`, () => `${r.int(1, 9)}.${r.int(0, 9)}e-${r.int(1, 9)}`,
    ])();
    return new NumberText(r.pick(['', '', '-']) + digits);
  }

  scalar(type) {
    const r = this.random;
    if (r.chance(0.02)) return r.pick([true, false, this.number(), this.canonical.text(), new Map(), new Map([['$ref', this.reference()]])]);
    const name = type.split('/').pop();
    if (name === 'boolean' && r.chance(0.7)) return r.chance(0.5);
    const integer = /integer|long|int|short|byte/i.test(name);
    const narrow = /^(unsigned)?(int|short|byte)$/i.test(name);
    if ((integer || ['decimal', 'double', 'float'].includes(name)) && r.chance(narrow ? 0.85 : 0.25)) return this.number();
    if (integer) return r.chance(0.9) ? this.integer() : this.canonical.mutate(this.integer());
    const carrier = CARRIER[name] ?? name;
    return r.chance(0.9) ? this.canonical.valid(carrier) : this.canonical.lexical(carrier);
  }

  reference() {
    const r = this.random;
    if (r.chance(0.02)) return this.canonical.text(0, 4);
    const version = r.pick(['', '@1.0.0', '@1.0.0', '@1.1.0', '@1.2.0', '@1.3.0', '@2.0.0', '@01.0.0', '@1.0']);
    return `${r.pick(['example.com/data', SHOP])}${version}/${r.pick(['a', 'b', 'red', 'blue', 'green', this.canonical.text(1, 2)])}${r.chance(0.02) ? '#at' : ''}`;
  }

  typeUri() {
    const r = this.random;
    if (r.chance(0.9)) return r.pick(Object.keys(SCHEMA.classes));
    const early = `example.com/early@0.${r.int(2, 4)}.${r.int(0, 2)}/Part`;
    return r.pick([early, 'example.com/depot@1.0.0/Shelf', `${SHOP}${r.pick(['', '@1.0.0', '@1.1.5', '@1.3.0', '@2.0.1', '@3.0.0', '@1.2'])}/${r.pick(['Part', 'Thing', 'part'])}`, this.canonical.text(0, 4)]);
  }

  /** Adds a node's types: one, or a sorted set of several, or a set that breaks some rule of theirs. */
  typed(node, typeUri) {
    const r = this.random;
    node.set('$type', typeUri);
    if (!r.chance(0.1)) return;
    const types = [...new Set([typeUri, ...r.many(1, 3, () => this.typeUri())])].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    if (r.chance(0.2)) r.pick([() => types.reverse(), () => types.push(types.at(-1)), () => types.splice(1), () => types.push(null), () => types.splice(types.indexOf(typeUri), 1)])();
    node.set('$types', types);
  }

  held(prop, depth) {
    const r = this.random;
    if (r.chance(0.02)) return null;
    if (prop.kind === 'datatype') return this.scalar(prop.datatype);
    if (r.chance(0.02)) return r.pick([true, this.number(), this.canonical.text()]);
    if (depth === 0 || r.chance(0.4)) {
      const reference = new Map([['$ref', r.chance(0.98) ? this.reference() : r.pick([this.number(), null])]]);
      if (r.chance(0.03)) reference.set(r.pick(['$type', '$name', 'label']), 'beside');
      return reference;
    }
    const explicit = r.chance(0.4) ? this.typeUri() : undefined;
    const embedded = new Map();
    if (explicit !== undefined) this.typed(embedded, explicit);
    if (r.chance(0.3)) embedded.set('$name', r.chance(0.95) ? this.canonical.text(0, 3) : this.number());
    if (r.chance(0.01)) embedded.set('$id', this.reference());
    return this.fields(embedded, SCHEMA.classes[explicit ?? prop.range] ?? SCHEMA.classes[`${SHOP}@1.2.0/Part`], depth - 1);
  }

  value(prop, depth) {
    const r = this.random;
    if (!r.chance(0.15)) return this.held(prop, depth);
    return r.many(0, 3, () => (r.chance(0.02) ? [this.held(prop, depth)] : this.held(prop, depth)));
  }

  fields(node, { props }, depth) {
    const r = this.random;
    for (const name of r.many(0, 4, () => r.pick(Object.keys(props)))) node.set(name, this.value(props[name], depth));
    return node;
  }

  /** What another package states about a node, which a codec carries and doesn't hash. */
  stated() {
    const r = this.random;
    return [r.pick(['example.com/style@1.0.0/colour', 'label', 'valueOf', 'constructor', 'name', this.canonical.text(0, 3)]), r.pick([() => this.canonical.text(), () => this.number(), () => null, () => [true, this.number()], () => new Map([['$ref', this.reference()]])])()];
  }

  node(asNode) {
    const r = this.random;
    const typeUri = this.typeUri();
    const node = new Map();
    if (r.chance(0.99)) this.typed(node, typeUri);
    if (r.chance(0.97)) node.set('$id', `example.com/data@1.0.0/${r.chance(0.8) ? r.pick(['a', 'b', 'B', 'z']) : this.canonical.text(1, 3)}`);
    if (r.chance(0.03)) node.set(r.pick(['$name', '$contentHash', '$version', '$other']), this.canonical.text(0, 3));
    this.fields(node, SCHEMA.classes[typeUri] ?? SCHEMA.classes[`${SHOP}@1.2.0/Part`], 2);
    if (r.chance(0.08)) {
      const all = r.many(1, 3, () => this.stated());
      if (asNode) node.set('$extra', new Map(all));
      else for (const [name, value] of all) node.set(name, value);
    }
    return node;
  }

  /** A package names each subject once, as `form`'s do. */
  package() {
    const r = this.random;
    const byId = new Map(r.many(1, 3, () => this.node(true)).map((node) => [node.get('$id'), node]));
    return ['package', r.chance(0.9) ? encode(this.canonical.text()) : '-', ...tokens([...byId.values()])];
  }

  /** The object JSON gives: its extras beside its fields, in any order. */
  read() {
    return ['read', ...tokens(this.node(false))];
  }

  write() {
    return ['write', ...tokens(this.node(true))];
  }

  is() {
    const node = new Map();
    if (this.random.chance(0.97)) this.typed(node, this.typeUri());
    return ['is', encode(this.typeUri()), ...tokens(node)];
  }

  member() {
    return ['member', encode(this.reference())];
  }
}

export function generate(seed, count) {
  const codec = new Codec(seed);
  return ['package', 'write', 'read', 'is', 'member'].flatMap((kind) => Array.from({ length: count }, () => codec[kind]().join(' ')));
}
