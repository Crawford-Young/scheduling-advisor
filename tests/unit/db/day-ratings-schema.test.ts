import { describe, it, expect } from 'vitest'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { dayRatings, users } from '@/db/schema'

// cybond-specs#34: one private 1-5 rating per person per local date; account
// deletion removes them (cascade). Birth year is an optional users column.
const config = getTableConfig(dayRatings)

function column(name: string) {
  const col = config.columns.find((c) => c.name === name)
  if (!col) throw new Error(`no column ${name}`)
  return col
}

describe('day_ratings table', () => {
  it('keys each row to a user, deleted with the account', () => {
    expect(column('user_id').notNull).toBe(true)
    const fk = config.foreignKeys.find((f) =>
      f.reference().columns.some((c) => c.name === 'user_id'),
    )
    expect(fk?.reference().foreignTable).toBe(users)
    expect(fk?.onDelete).toBe('cascade')
  })

  it('stores the local date as a Postgres date read back as YYYY-MM-DD text', () => {
    const date = column('date')
    expect(date.notNull).toBe(true)
    expect(date.getSQLType()).toBe('date')
    expect(date.dataType).toBe('string')
  })

  it('stores the rating as a NOT NULL smallint checked to 1..5', () => {
    const rating = column('rating')
    expect(rating.notNull).toBe(true)
    expect(rating.getSQLType()).toBe('smallint')
    expect(config.checks.map((c) => c.name)).toContain('day_ratings_rating_range')
  })

  it('stores the optional day note as nullable text with no default (migration 0039)', () => {
    const note = column('note')
    expect(note.notNull).toBe(false)
    expect(note.hasDefault).toBe(false)
    expect(note.getSQLType()).toBe('text')
  })

  it('has timestamptz created_at and updated_at', () => {
    for (const name of ['created_at', 'updated_at']) {
      expect(column(name).notNull).toBe(true)
      expect(column(name).getSQLType()).toBe('timestamp with time zone')
    }
  })

  it('allows one rating per user per date', () => {
    const unique = config.uniqueConstraints.find((u) => u.name === 'day_ratings_user_date_unique')
    expect(unique?.columns.map((c) => c.name)).toEqual(['user_id', 'date'])
  })
})

describe('users.birth_year', () => {
  it('is a nullable smallint', () => {
    const col = getTableConfig(users).columns.find((c) => c.name === 'birth_year')
    expect(col?.notNull).toBe(false)
    expect(col?.getSQLType()).toBe('smallint')
  })
})
