// drizzle-kit turns the generated schema into the SQL migration the check applies.
export default {
  dialect: 'postgresql',
  schema: './auth-schema.mjs',
  out: './drizzle',
}
