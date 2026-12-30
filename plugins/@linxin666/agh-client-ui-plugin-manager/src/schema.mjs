// TypeBox-shaped schemas: the same Kind/Optional tagging the host reads at registration.
const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

export { Kind }

export const string = (maxLength = 256, minLength = 1) => ({
  [Kind]: 'String',
  type: 'string',
  minLength,
  maxLength,
})

export const boolean = () => ({ [Kind]: 'Boolean', type: 'boolean' })

export const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })

export const array = (items, maxItems = 200) => ({
  [Kind]: 'Array',
  type: 'array',
  items,
  minItems: 0,
  maxItems,
})

export const object = (properties) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required: Object.keys(properties).filter((key) => !properties[key][Optional]),
  additionalProperties: false,
})
