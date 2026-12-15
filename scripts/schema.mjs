import ts from "typescript"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
const file = ts.createSourceFile("wire.ts", readFileSync("src/wire.ts","utf8"), ts.ScriptTarget.ES2022, true)
const defs = Object.create(null)
const ref = name => ({ $ref: "#/$defs/" + name })
const str = pattern => ({ type:"string", pattern })
function shape(t) {
  if (ts.isTypeReferenceNode(t)) return ref(t.typeName.getText(file))
  if (ts.isArrayTypeNode(t)) return { type:"array", items:shape(t.elementType) }
  if (ts.isUnionTypeNode(t)) return { oneOf:t.types.map(shape) }
  if (ts.isLiteralTypeNode(t)) return { const:JSON.parse(t.literal.getText(file)) }
  if (ts.isTypeLiteralNode(t)) {
    const properties = Object.fromEntries(t.members.map(m => [m.name.getText(file),shape(m.type)]))
    return { type:"object", properties, required:Object.keys(properties), additionalProperties:false }
  }
  if (t.kind === ts.SyntaxKind.StringKeyword) return { type:"string", minLength:1 }
  if (t.kind === ts.SyntaxKind.BooleanKeyword) return { type:"boolean" }
  if (t.kind === ts.SyntaxKind.NumberKeyword) return { type:"integer", minimum:0, maximum:Number.MAX_SAFE_INTEGER }
  throw Error(t.getText(file))
}
for (const node of file.statements) {
  if (!ts.isTypeAliasDeclaration(node)) throw Error("alias only")
  defs[node.name.text] = shape(node.type)
}
defs.H = str("^[0-9a-f]{64}$")
defs.GitId = str("^(?:[0-9a-f]{40}|[0-9a-f]{64})$")
defs.Id = str("^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$")
defs.Path = str("^[A-Za-z0-9_.@+-]+(?:/[A-Za-z0-9_.@+-]+)*$")
const bundle = { $schema:"https://json-schema.org/draft/2020-12/schema",
  $id:"urn:delta-woven:wire:1", ...ref("Event"), $defs:defs }
mkdirSync("schemas",{recursive:true})
writeFileSync("schemas/wire.v1.json",JSON.stringify(bundle,null,2).replaceAll("\n","\r\n")+"\r\n")
