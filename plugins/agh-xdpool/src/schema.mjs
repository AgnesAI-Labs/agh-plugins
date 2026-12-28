// Same TypeBox Kind tagging the harness uses for tool schemas; no runtime dependency.
const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

export const string = (maxLength = 4096, minLength = 1) => ({
  [Kind]: 'String',
  type: 'string',
  minLength,
  maxLength,
})

export const boolean = () => ({ [Kind]: 'Boolean', type: 'boolean' })

export const integer = (minimum, maximum) => ({
  [Kind]: 'Integer',
  type: 'integer',
  minimum,
  maximum,
})

export const enumeration = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', const: value, type: 'string' })),
})

export const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })

export const object = (properties) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required: Object.keys(properties).filter((key) => !properties[key][Optional]),
  additionalProperties: false,
})
