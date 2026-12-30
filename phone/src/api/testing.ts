/** For tests only: validates a value against one `$defs` shape of the published JSON Schema. */
import Ajv2020 from 'ajv/dist/2020'
import addFormats from 'ajv-formats'

import schema from './schema.json'

const ajv = new Ajv2020({ strict: false })
addFormats(ajv)
ajv.addSchema(schema, 'api')

/** The validation errors, or an empty list when the value passes. */
export function schemaErrors(definition: string, value: unknown): readonly unknown[] {
  const validate = ajv.getSchema(`api#/$defs/${definition}`)
  if (!validate) throw new Error(`No schema named ${definition}`)
  void validate(value)
  return validate.errors ?? []
}
