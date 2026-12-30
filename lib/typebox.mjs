// 零依赖 TypeBox 形状构造器：只产出宿主可解释的普通对象模式。
// 所有构造器都通过非全局标识符导出，避免宿主内联模块时遮蔽 JS 全局对象。

const KIND = Symbol.for('TypeBox.Kind')
const OPTIONAL = Symbol.for('TypeBox.Optional')

const tbString = (options = {}) => ({ [KIND]: 'String', type: 'string', ...options })
const tbNumber = (options = {}) => ({ [KIND]: 'Number', type: 'number', ...options })
const tbBoolean = (options = {}) => ({ [KIND]: 'Boolean', type: 'boolean', ...options })
const tbLiteral = (value) => ({ [KIND]: 'Literal', const: value, type: typeof value })

const tbOptional = (schema) => ({ ...schema, [OPTIONAL]: true })

const tbArray = (items, options = {}) => ({ [KIND]: 'Array', type: 'array', items, ...options })

const tbUnion = (variants, options = {}) => ({ [KIND]: 'Union', anyOf: variants, ...options })

const tbObject = (properties, options = {}) => {
  const required = Object.keys(properties).filter((key) => properties[key]?.[OPTIONAL] !== true)
  return { [KIND]: 'Object', type: 'object', properties, required, ...options }
}

export const Type = {
  String: tbString,
  Number: tbNumber,
  Boolean: tbBoolean,
  Literal: tbLiteral,
  Optional: tbOptional,
  Array: tbArray,
  Union: tbUnion,
  Object: tbObject,
}
