// Zero-dependency TypeBox shape builders.
//
// The AGH host only interprets schemas carrying `Symbol.for("TypeBox.Kind")` on every node;
// a plain JSON Schema object fails at call time with "schema could not be interpreted", which
// is exactly what happened when this plugin passed bare JSON Schema property maps.
//
// TypeBox schemas are plain objects plus that symbol (optional members additionally carry
// `Symbol.for("TypeBox.Optional")`), so the builders below produce the same shape without a
// third-party dependency in the packed plugin.
//
// Constructors are named `tbObject`, `tbString`, ... on purpose: the host inlines plugin
// modules into one scope, and exporting functions named `Object`/`String`/`Array` would
// shadow the globals of the bundler and the rest of the package.

const Kind = Symbol.for('TypeBox.Kind')
const OptionalKind = Symbol.for('TypeBox.Optional')

function schema(kind, fields) {
  return { [Kind]: kind, ...fields }
}

function isOptional(value) {
  return Boolean(value && typeof value === 'object' && value[OptionalKind] === 'Optional')
}

function tbString(options = {}) {
  return schema('String', { type: 'string', ...options })
}

function tbNumber(options = {}) {
  return schema('Number', { type: 'number', ...options })
}

function tbInteger(options = {}) {
  return schema('Integer', { type: 'integer', ...options })
}

function tbBoolean(options = {}) {
  return schema('Boolean', { type: 'boolean', ...options })
}

function tbLiteral(value, options = {}) {
  return schema('Literal', { const: value, type: typeof value, ...options })
}

function tbArray(items, options = {}) {
  return schema('Array', { type: 'array', items, ...options })
}

function tbUnion(anyOf, options = {}) {
  return schema('Union', { anyOf, ...options })
}

function tbObject(properties, options = {}) {
  const required = globalThis.Object.keys(properties).filter((key) => !isOptional(properties[key]))
  return schema('Object', { type: 'object', properties, required, ...options })
}

function tbOptional(value) {
  return { ...value, [OptionalKind]: 'Optional' }
}

export const Type = {
  Object: tbObject,
  String: tbString,
  Number: tbNumber,
  Integer: tbInteger,
  Boolean: tbBoolean,
  Array: tbArray,
  Literal: tbLiteral,
  Union: tbUnion,
  Optional: tbOptional,
}
