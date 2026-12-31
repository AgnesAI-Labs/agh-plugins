// 宿主为插件提供 @sinclair/typebox（见 package.json agnes.hostProvidedExternals）。
// 但在宿主之外（例如工厂的只读工具探针）解析不到这个包，所以这里动态取：
// 拿得到就用真 TypeBox，拿不到就退到一份结构等价的最小实现——它同样在每个节点上带
// Symbol.for('TypeBox.Kind')，因此宿主侧 schema 解释器一样认得。

const OPTIONAL = Symbol.for('TypeBox.Optional')
export const Kind = Symbol.for('TypeBox.Kind')

function fallbackType() {
  const node = (kind, extra = {}) => ({ [Kind]: kind, ...extra })
  const Type = {
    String: (opts = {}) => node('String', { type: 'string', ...opts }),
    Number: (opts = {}) => node('Number', { type: 'number', ...opts }),
    Integer: (opts = {}) => node('Integer', { type: 'integer', ...opts }),
    Boolean: (opts = {}) => node('Boolean', { type: 'boolean', ...opts }),
    Array: (items, opts = {}) => node('Array', { type: 'array', items, ...opts }),
    Optional: (schema) => ({ ...schema, [OPTIONAL]: 'Optional' }),
    Object: (properties = {}, opts = {}) => {
      const required = Object.keys(properties).filter((k) => {
        const prop = properties[k]
        return !(prop && typeof prop === 'object' && OPTIONAL in prop)
      })
      return node('Object', { type: 'object', properties, ...(required.length ? { required } : {}), ...opts })
    },
  }
  return Type
}

export async function loadType() {
  try {
    const mod = await import('@sinclair/typebox')
    if (mod?.Type) return mod.Type
  } catch {
    // 宿主外解析不到：用本地等价实现顶上
  }
  return fallbackType()
}
