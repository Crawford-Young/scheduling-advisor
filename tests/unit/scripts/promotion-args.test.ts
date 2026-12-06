import { describe, expect, it } from 'vitest'
import {
  MAX_CODE_LENGTH,
  MIN_CODE_LENGTH,
  describePromotion,
  parseCommand,
  promotionStatus,
} from '../../../scripts/db/promotion-args.mjs'

const NOW = new Date('2027-01-04T12:00:00Z')
const ID = '3f2a6c1e-8a4b-4c2d-9e1f-0a1b2c3d4e5f'

const signupArgs = [
  'create',
  '--kind',
  'signup',
  '--label',
  'Launch week',
  '--tokens',
  '50',
  '--starts',
  '2027-01-05T00:00:00Z',
  '--ends',
  '2027-01-12T00:00:00Z',
]

function create(extra: readonly string[] = [], base: readonly string[] = signupArgs) {
  return parseCommand([...base, ...extra], NOW)
}

describe('parseCommand', () => {
  it('shows the usage for no arguments, help, -h and --help', () => {
    for (const argv of [[], ['help'], ['-h'], ['--help']]) {
      expect(parseCommand(argv, NOW)).toEqual({ command: 'help' })
    }
  })

  it('parses list, which only reads', () => {
    expect(parseCommand(['list'], NOW)).toEqual({ command: 'list' })
  })

  it('refuses list with extra arguments', () => {
    expect(() => parseCommand(['list', '--apply'], NOW)).toThrow('list takes no arguments')
  })

  it('refuses an unknown command without echoing it', () => {
    expect(() => parseCommand(['drop-everything'], NOW)).toThrow(
      'unknown command (expected create, end, list or help)',
    )
  })

  describe('create', () => {
    it('parses a signup deal as a dry run by default', () => {
      expect(create()).toEqual({
        command: 'create',
        apply: false,
        promotion: {
          kind: 'signup',
          code: null,
          label: 'Launch week',
          tokens: 50,
          startsAt: new Date('2027-01-05T00:00:00Z'),
          endsAt: new Date('2027-01-12T00:00:00Z'),
          maxGrants: null,
        },
      })
    })

    it('writes only with --apply', () => {
      expect(create(['--apply'])).toMatchObject({ command: 'create', apply: true })
    })

    it('takes --flag=value as well as --flag value', () => {
      const parsed = parseCommand(
        [
          'create',
          '--kind=signup',
          '--label=Launch week',
          '--tokens=50',
          '--starts=2027-01-05T00:00:00Z',
          '--ends=2027-01-12T00:00:00Z',
          '--max-grants=500',
        ],
        NOW,
      )
      expect(parsed).toMatchObject({ promotion: { tokens: 50, maxGrants: 500 } })
    })

    it('reads a zone offset and "now" as the start', () => {
      const parsed = create(
        [],
        [
          'create',
          '--kind',
          'signup',
          '--label',
          'Launch week',
          '--tokens',
          '50',
          '--starts',
          'now',
          '--ends',
          '2027-01-12T00:00:00-05:00',
        ],
      )
      expect(parsed).toMatchObject({
        promotion: { startsAt: NOW, endsAt: new Date('2027-01-12T05:00:00Z') },
      })
    })

    it('parses a code deal with a cap', () => {
      const parsed = create(
        ['--max-grants', '200'],
        [...signupArgs.slice(0, 2), 'code', ...signupArgs.slice(3), '--code', 'LAUNCH-2027'],
      )
      expect(parsed).toMatchObject({
        promotion: { kind: 'code', code: 'LAUNCH-2027', maxGrants: 200 },
      })
    })

    it('requires a code for a code deal and refuses one on a signup deal', () => {
      const codeKind = [...signupArgs.slice(0, 2), 'code', ...signupArgs.slice(3)]
      expect(() => create([], codeKind)).toThrow('--code is required for a code deal')
      expect(() => create(['--code', 'LAUNCH-2027'])).toThrow(
        '--code is only for a code deal (a signup deal has none)',
      )
    })

    it('refuses a code that is short, long or has other characters', () => {
      const codeKind = [...signupArgs.slice(0, 2), 'code', ...signupArgs.slice(3)]
      const message = `--code must be ${MIN_CODE_LENGTH}-${MAX_CODE_LENGTH} letters, digits or dashes`
      for (const code of [
        'SHORT',
        'A'.repeat(MAX_CODE_LENGTH + 1),
        'LAUNCH 2027',
        'LAUNCH_2027!',
      ]) {
        expect(() => create(['--code', code], codeKind)).toThrow(message)
      }
    })

    it('requires every field', () => {
      for (const flag of ['--kind', '--label', '--tokens', '--starts', '--ends']) {
        const i = signupArgs.indexOf(flag)
        const without = [...signupArgs.slice(0, i), ...signupArgs.slice(i + 2)]
        expect(() => create([], without)).toThrow(`${flag} is required`)
      }
    })

    it('refuses an unknown kind', () => {
      const bad = [...signupArgs.slice(0, 2), 'referral', ...signupArgs.slice(3)]
      expect(() => create([], bad)).toThrow('--kind must be signup or code')
    })

    it('refuses a blank, long or control-character label', () => {
      const at = signupArgs.indexOf('--label') + 1
      for (const label of ['  ', 'x'.repeat(61), 'Launch\nweek']) {
        const bad = signupArgs.map((arg, i) => (i === at ? label : arg))
        expect(() => create([], bad)).toThrow('--label must be 1-60 characters on one line')
      }
    })

    it('trims the label', () => {
      const at = signupArgs.indexOf('--label') + 1
      const padded = signupArgs.map((arg, i) => (i === at ? '  Launch week ' : arg))
      expect(create([], padded)).toMatchObject({ promotion: { label: 'Launch week' } })
    })

    it('refuses tokens and a cap that are not whole numbers in range', () => {
      const at = signupArgs.indexOf('--tokens') + 1
      for (const tokens of ['0', '-5', '2.5', '1e3', 'fifty', '1000001']) {
        const bad = signupArgs.map((arg, i) => (i === at ? tokens : arg))
        expect(() => create([], bad)).toThrow('--tokens must be a whole number from 1 to 1000000')
      }
      for (const cap of ['0', '1.5', 'many']) {
        expect(() => create(['--max-grants', cap])).toThrow(
          '--max-grants must be a whole number from 1 to 1000000',
        )
      }
    })

    it('refuses a time without a zone, an impossible date or free text', () => {
      const at = signupArgs.indexOf('--starts') + 1
      for (const starts of ['2027-01-05T00:00:00', '2027-01-05', '2027-02-30T00:00Z', 'tomorrow']) {
        const bad = signupArgs.map((arg, i) => (i === at ? starts : arg))
        expect(() => create([], bad)).toThrow(
          '--starts must be an ISO time with a zone, like 2027-01-05T09:00:00Z, or now',
        )
      }
    })

    it('refuses "now" as the end', () => {
      const at = signupArgs.indexOf('--ends') + 1
      const bad = signupArgs.map((arg, i) => (i === at ? 'now' : arg))
      expect(() => create([], bad)).toThrow('--ends must be an ISO time with a zone')
    })

    it('refuses a window that ends before it starts or is already over', () => {
      const ends = signupArgs.indexOf('--ends') + 1
      const backwards = signupArgs.map((arg, i) => (i === ends ? '2027-01-05T00:00:00Z' : arg))
      expect(() => create([], backwards)).toThrow('--ends must be after --starts')
      const starts = signupArgs.indexOf('--starts') + 1
      const over = signupArgs.map((arg, i) =>
        i === starts ? '2027-01-01T00:00:00Z' : i === ends ? '2027-01-02T00:00:00Z' : arg,
      )
      expect(() => create([], over)).toThrow('--ends is already in the past')
    })

    it('refuses unknown flags, repeated flags, stray words and a flag with no value', () => {
      expect(() => create(['--token', '5'])).toThrow('unknown option (see --help)')
      expect(() => create(['--tokens', '60'])).toThrow('--tokens is given twice')
      expect(() => create(['extra'])).toThrow('unexpected argument (see --help)')
      expect(() => create(['--max-grants'])).toThrow('--max-grants needs a value')
      expect(() => create(['--apply=yes'])).toThrow('--apply takes no value')
    })
  })

  describe('end', () => {
    it('parses the deal id as a dry run by default', () => {
      expect(parseCommand(['end', ID], NOW)).toEqual({ command: 'end', apply: false, id: ID })
    })

    it('writes only with --apply, before or after the id', () => {
      expect(parseCommand(['end', ID, '--apply'], NOW)).toMatchObject({ apply: true })
      expect(parseCommand(['end', '--apply', ID], NOW)).toMatchObject({ apply: true, id: ID })
    })

    it('lowercases the id', () => {
      expect(parseCommand(['end', ID.toUpperCase()], NOW)).toMatchObject({ id: ID })
    })

    it('needs exactly one deal id and no other options', () => {
      expect(() => parseCommand(['end'], NOW)).toThrow('end needs the deal id (see list)')
      expect(() => parseCommand(['end', 'not-a-uuid'], NOW)).toThrow(
        'end needs the deal id (see list)',
      )
      expect(() => parseCommand(['end', ID, ID], NOW)).toThrow('end needs the deal id (see list)')
      expect(() => parseCommand(['end', ID, '--tokens', '5'], NOW)).toThrow(
        'unknown option (see --help)',
      )
    })
  })
})

const row = {
  id: ID,
  kind: 'signup',
  code: null,
  label: 'Launch week',
  tokens: 50,
  startsAt: new Date('2027-01-05T00:00:00Z'),
  endsAt: new Date('2027-01-12T00:00:00Z'),
  maxGrants: 2,
  grants: 1,
}

describe('promotionStatus', () => {
  it('is scheduled before its start and active from it', () => {
    expect(promotionStatus(row, NOW)).toBe('scheduled')
    expect(promotionStatus(row, row.startsAt)).toBe('active')
  })

  it('is ended from its end on, which is exclusive', () => {
    expect(promotionStatus(row, row.endsAt)).toBe('ended')
  })

  it('is full inside its window once the grants reach the cap', () => {
    const inside = new Date('2027-01-06T00:00:00Z')
    expect(promotionStatus({ ...row, grants: 2 }, inside)).toBe('full')
    expect(promotionStatus({ ...row, maxGrants: null, grants: 9 }, inside)).toBe('active')
  })

  it('accepts the timestamps as strings', () => {
    const asText = { ...row, startsAt: '2027-01-05T00:00:00Z', endsAt: '2027-01-12T00:00:00Z' }
    expect(promotionStatus(asText, NOW)).toBe('scheduled')
  })
})

describe('describePromotion', () => {
  it('names a signup deal, its window in UTC, its grants and its status', () => {
    expect(describePromotion(row, NOW)).toBe(
      `${ID}  scheduled  signup  "Launch week"  50 tokens  ` +
        '2027-01-05 00:00 UTC -> 2027-01-12 00:00 UTC  grants 1 of 2',
    )
  })

  it('names a code deal by its code, with no cap', () => {
    const code = { ...row, kind: 'code', code: 'LAUNCH-2027', maxGrants: null, grants: 0 }
    expect(describePromotion(code, NOW)).toContain('code LAUNCH-2027  "Launch week"')
    expect(describePromotion(code, NOW)).toContain('grants 0 (no cap)')
  })

  it('leaves out the id and grants of a deal not yet written', () => {
    const draft = { ...row, id: undefined, grants: undefined }
    expect(describePromotion(draft, NOW)).toBe(
      'scheduled  signup  "Launch week"  50 tokens  ' +
        '2027-01-05 00:00 UTC -> 2027-01-12 00:00 UTC  cap 2',
    )
  })
})
