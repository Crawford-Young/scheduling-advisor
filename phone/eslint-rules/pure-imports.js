// The wall around src/pure/: a file in it may import only from inside it, so the helpers can
// later be published on their own (docs/agents/phone.md).
const path = require('node:path')

const PURE = path.join(__dirname, '..', 'src', 'pure')
const ALIAS = '@/pure/'

function staysInPure(specifier, fromFile) {
  let target
  if (specifier.startsWith(ALIAS)) target = path.join(PURE, specifier.slice(ALIAS.length))
  else if (specifier.startsWith('.')) target = path.resolve(path.dirname(fromFile), specifier)
  else return false
  return target === PURE || target.startsWith(PURE + path.sep)
}

/** @type {import('eslint').Rule.RuleModule} */
module.exports = {
  meta: {
    type: 'problem',
    schema: [],
    messages: { outside: 'src/pure/ may import only from inside src/pure/.' },
  },
  create(context) {
    const file = context.filename
    if (!file.startsWith(PURE + path.sep)) return {}

    function check(source) {
      if (!source) return
      if (typeof source.value !== 'string' || !staysInPure(source.value, file)) {
        context.report({ node: source, messageId: 'outside' })
      }
    }

    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
      TSImportType: (node) => check(node.source ?? node.argument?.literal),
      'CallExpression[callee.name="require"]': (node) => check(node.arguments[0]),
    }
  },
}
