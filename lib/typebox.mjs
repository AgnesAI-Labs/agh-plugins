// 零依赖的 TypeBox 形状构造器。
//
// AGH 宿主只接受带 `TypeBox.Kind` 的 schema 对象（纯 JSON Schema 会被判为
// "schema could not be interpreted"）。TypeBox 的 schema 本质就是普通对象 +
// `Symbol.for("TypeBox.Kind")`（可选字段再加 `Symbol.for("TypeBox.Optional")`），
// 所以这里直接按同一形状产出，避免在零 node_modules 的隔离探针/安装环境里
// 依赖第三方包解析（源包曾因此 tool.probe 失败）。
//
// 注意：本模块的构造函数一律使用不以 JS 全局命名的标识符（tbObject 等），
// 并以 `Type` 对象聚合导出。宿主打包插件时会把各模块内联进同一个模块作用域，
// 若直接 `export function Object/String/Array`，内联后会在整包作用域遮蔽同名
// 全局（连同打包器辅助代码），导致 "plugin module cannot be loaded"。
//
// 只实现本插件声明参数所需的子集：Object / String / Number / Boolean /
// Array / Literal / Union / Optional。字段名与 TypeBox 一致，调用方无需改动。

const Kind = Symbol.for("TypeBox.Kind");
const OptionalKind = Symbol.for("TypeBox.Optional");

function schema(kind, fields) {
  return { [Kind]: kind, ...fields };
}

function isOptional(value) {
  return Boolean(value && typeof value === "object" && value[OptionalKind] === "Optional");
}

function tbString(options = {}) {
  return schema("String", { type: "string", ...options });
}

function tbNumber(options = {}) {
  return schema("Number", { type: "number", ...options });
}

function tbBoolean(options = {}) {
  return schema("Boolean", { type: "boolean", ...options });
}

function tbLiteral(value, options = {}) {
  return schema("Literal", { const: value, type: typeof value, ...options });
}

function tbArray(items, options = {}) {
  return schema("Array", { type: "array", items, ...options });
}

function tbUnion(anyOf, options = {}) {
  return schema("Union", { anyOf, ...options });
}

function tbObject(properties, options = {}) {
  const required = globalThis.Object.keys(properties).filter((key) => !isOptional(properties[key]));
  return schema("Object", { type: "object", properties, required, ...options });
}

function tbOptional(value) {
  return { ...value, [OptionalKind]: "Optional" };
}

export const Type = {
  Object: tbObject,
  String: tbString,
  Number: tbNumber,
  Boolean: tbBoolean,
  Array: tbArray,
  Literal: tbLiteral,
  Union: tbUnion,
  Optional: tbOptional,
};
