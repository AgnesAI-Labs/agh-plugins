// TypeBox-shaped schema builders. The host tool interpreter reads the
// TypeBox.Kind symbol, so every parameters object must carry it; a plain JSON
// Schema object fails registration with "schema could not be interpreted".

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

export function string(options = {}) {
  return {
    [Kind]: 'String',
    type: 'string',
    ...(options.minLength === undefined ? {} : { minLength: options.minLength }),
    ...(options.maxLength === undefined ? {} : { maxLength: options.maxLength }),
    ...(options.pattern === undefined ? {} : { pattern: options.pattern }),
    ...(options.description === undefined ? {} : { description: options.description }),
  }
}

export function boolean(description) {
  return { [Kind]: 'Boolean', type: 'boolean', ...(description === undefined ? {} : { description }) }
}

export function integer(description, minimum, maximum) {
  return {
    [Kind]: 'Integer',
    type: 'integer',
    ...(minimum === undefined ? {} : { minimum }),
    ...(maximum === undefined ? {} : { maximum }),
    ...(description === undefined ? {} : { description }),
  }
}

export function enumeration(values, description) {
  return {
    [Kind]: 'Union',
    anyOf: values.map((value) => ({ [Kind]: 'Literal', const: value, type: 'string' })),
    ...(description === undefined ? {} : { description }),
  }
}

export function optional(schema) {
  return { ...schema, [Optional]: 'Optional' }
}

export function object(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}
