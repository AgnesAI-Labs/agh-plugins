// TypeBox-compatible schema builders, tagged with the same Kind symbols the
// Host schema interpreter reads, so no @sinclair/typebox dependency is needed.
const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

export const string = (options = {}) => ({
  [Kind]: 'String',
  type: 'string',
  minLength: 0,
  maxLength: options.maxLength ?? 4096,
  ...(options.minLength === undefined ? {} : { minLength: options.minLength }),
  ...(options.pattern === undefined ? {} : { pattern: options.pattern }),
  ...(options.description === undefined ? {} : { description: options.description }),
})

export const boolean = (description) => ({
  [Kind]: 'Boolean',
  type: 'boolean',
  ...(description === undefined ? {} : { description }),
})

export const enumeration = (values, description) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', const: value, type: 'string' })),
  ...(description === undefined ? {} : { description }),
})

export const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })

export const object = (properties) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required: Object.keys(properties).filter((key) => !properties[key][Optional]),
  additionalProperties: false,
})

export const array = (items, options = {}) => ({
  [Kind]: 'Array',
  type: 'array',
  items,
  ...(options.maxItems === undefined ? {} : { maxItems: options.maxItems }),
})
