import { vi } from 'vitest'

/**
 * A step-counting model of a backtracking regular-expression engine, for the
 * tests that hold a scrub to linear time without a clock (#517, #378).
 *
 * `workDuring` routes every `RegExp.prototype.exec` call made inside its action
 * through the model, which repeats V8's search (every start position in turn,
 * greedy and lazy choices in V8's order, look-arounds tried as a whole) and
 * counts each instruction it runs, backtracking included. V8's own result is
 * still what the caller gets, and the model must agree with it on every call,
 * so the count is the work of the very matches the code under test makes.
 * `String.prototype.replace`, `match` and the rest reach the patched `exec` by
 * the language's own rules (RegExpExec), so they are counted too.
 *
 * The count is deterministic: a load on the machine cannot move it. A pattern
 * that rescans a run from every position makes it grow with the square of the
 * input, and one that backtracks exponentially stops at the budget. Syntax the
 * model does not cover is refused, never guessed at.
 */

/** The native method, taken before any test can replace it. */
const nativeExec = RegExp.prototype.exec
const MODELLED_FLAGS = new Set(['g', 'u', 'd'])
const LEAD_SURROGATE_MIN = 0xd800
const TRAIL_SURROGATE_MIN = 0xdc00
const SURROGATE_END = 0xe000
const PAIR_LENGTH = 2
/** `\uHHHH`, `\xHH`, `\cX` and `\d`: each escape's whole length in the source. */
const UNICODE_ESCAPE_LENGTH = 6
const HEX_ESCAPE_LENGTH = 4
const CONTROL_ESCAPE_LENGTH = 3
const PLAIN_ESCAPE_LENGTH = 2
const HEX_RADIX = 16
/*
 * The model's own patterns run through `nativeExec` only: through the patched
 * `exec` they would be modelled, and their parse would recurse without end.
 */
const COUNTED_QUANTIFIER = /^\{(\d+)(,(\d*))?\}/
/** A back-reference or a word boundary: not one character, and not modelled. */
const NOT_A_CHARACTER_ESCAPE = /^[1-9bBk]$/
const TRAIL_SURROGATE_ESCAPE = /^\\u[dD][c-fC-F][0-9a-fA-F]{2}$/
const LOOK_AROUND_OPEN = /^\(\?(<?)([=!])/
const NAMED_GROUP_OPEN = /^\(\?<[^>]+>/

export class WorkBudgetExceeded extends Error {}

class NotModelled extends Error {
  constructor(what: string, source: string) {
    super(`${what} is not modelled: /${source}/`)
  }
}

export interface Work {
  /** Instructions the model ran, over every search inside the action. */
  readonly steps: number
  /** Distinct expressions (source and flags) it modelled. */
  readonly expressions: number
}

interface CharNode {
  readonly kind: 'char'
  readonly test: (char: string) => boolean
}
interface SequenceNode {
  readonly kind: 'sequence'
  readonly items: readonly PatternNode[]
}
interface ChoiceNode {
  readonly kind: 'choice'
  readonly options: readonly PatternNode[]
}
interface RepeatNode {
  readonly kind: 'repeat'
  readonly body: PatternNode
  readonly min: number
  readonly max: number
  readonly greedy: boolean
}
interface LookNode {
  readonly kind: 'look'
  readonly body: PatternNode
  readonly behind: boolean
  readonly negate: boolean
}
interface EdgeNode {
  readonly kind: 'edge'
  readonly atStart: boolean
}
type PatternNode = CharNode | SequenceNode | ChoiceNode | RepeatNode | LookNode | EdgeNode

interface CharOp {
  readonly op: 'char'
  readonly test: (char: string) => boolean
  readonly backward: boolean
}
/** Try `first`; on failure come back and try `second`. Patched once both are known. */
interface SplitOp {
  readonly op: 'split'
  first: number
  second: number
}
interface JumpOp {
  readonly op: 'jump'
  to: number
}
interface EdgeOp {
  readonly op: 'edge'
  readonly atStart: boolean
}
interface LookOp {
  readonly op: 'look'
  readonly program: readonly Op[]
  readonly negate: boolean
}
/** Where a loop iteration began, so that an iteration matching nothing can be refused. */
interface MarkOp {
  readonly op: 'mark'
  readonly slot: number
}
interface ProgressOp {
  readonly op: 'progress'
  readonly slot: number
}
interface MatchOp {
  readonly op: 'match'
}
type Op = CharOp | SplitOp | JumpOp | EdgeOp | LookOp | MarkOp | ProgressOp | MatchOp

interface Program {
  readonly ops: readonly Op[]
  readonly unicode: boolean
}

interface Cursor {
  readonly source: string
  readonly unicode: boolean
  index: number
}

interface Counter {
  steps: number
  readonly budget: number
}

/** A one-character matcher, decided by V8 itself: classes, escapes and `.` mean what V8 says. */
function nativeChar(atom: string, unicode: boolean): CharNode {
  const expression = new RegExp(`^(?:${atom})$`, unicode ? 'u' : '')
  const known = new Map<string, boolean>()
  return {
    kind: 'char',
    test: (char) => {
      let result = known.get(char)
      if (result === undefined) {
        result = nativeExec.call(expression, char) !== null
        known.set(char, result)
      }
      return result
    },
  }
}

function literalChar(literal: string): CharNode {
  return { kind: 'char', test: (char) => char === literal }
}

function isLead(code: number): boolean {
  return code >= LEAD_SURROGATE_MIN && code < TRAIL_SURROGATE_MIN
}

function isTrail(code: number): boolean {
  return code >= TRAIL_SURROGATE_MIN && code < SURROGATE_END
}

/** The source length of the escape at the cursor, or a refusal for one that is not a character. */
function escapeLength(cursor: Cursor): number {
  const { source, index, unicode } = cursor
  const letter = source[index + 1] ?? ''
  if (nativeExec.call(NOT_A_CHARACTER_ESCAPE, letter) !== null)
    throw new NotModelled(`the escape \\${letter}`, source)
  if (
    letter === 'p' ||
    letter === 'P' ||
    (letter === 'u' && unicode && source[index + 2] === '{')
  ) {
    return source.indexOf('}', index) + 1 - index
  }
  if (letter === 'u') {
    const pair = source.slice(index + UNICODE_ESCAPE_LENGTH, index + UNICODE_ESCAPE_LENGTH * 2)
    const first = Number.parseInt(
      source.slice(index + PLAIN_ESCAPE_LENGTH, index + UNICODE_ESCAPE_LENGTH),
      HEX_RADIX,
    )
    // With the u flag, an escaped lead surrogate and trail surrogate are one character.
    return unicode && isLead(first) && nativeExec.call(TRAIL_SURROGATE_ESCAPE, pair) !== null
      ? UNICODE_ESCAPE_LENGTH * 2
      : UNICODE_ESCAPE_LENGTH
  }
  if (letter === 'x') return HEX_ESCAPE_LENGTH
  if (letter === 'c') return CONTROL_ESCAPE_LENGTH
  return PLAIN_ESCAPE_LENGTH
}

/** The source of the class at the cursor, brackets included. */
function classSource(cursor: Cursor): string {
  const { source, index } = cursor
  let end = index + 1
  while (source[end] !== ']') end += source[end] === '\\' ? PLAIN_ESCAPE_LENGTH : 1
  return source.slice(index, end + 1)
}

function parseGroup(cursor: Cursor): PatternNode {
  const { source } = cursor
  const rest = source.slice(cursor.index)
  const look = nativeExec.call(LOOK_AROUND_OPEN, rest)
  if (look) {
    cursor.index += look[0].length
    const body = parseChoice(cursor)
    cursor.index += 1
    return { kind: 'look', body, behind: look[1] === '<', negate: look[2] === '!' }
  }
  // A capture only matters to a back-reference, and those are refused.
  const named = nativeExec.call(NAMED_GROUP_OPEN, rest)
  cursor.index += named ? named[0].length : rest.startsWith('(?:') ? '(?:'.length : 1
  const body = parseChoice(cursor)
  cursor.index += 1
  return body
}

function parseAtom(cursor: Cursor): PatternNode {
  const { source, unicode } = cursor
  const char = source[cursor.index]!
  if (char === '(') return parseGroup(cursor)
  if (char === '^' || char === '$') {
    cursor.index += 1
    return { kind: 'edge', atStart: char === '^' }
  }
  let atom: string
  if (char === '[') atom = classSource(cursor)
  else if (char === '\\') atom = source.slice(cursor.index, cursor.index + escapeLength(cursor))
  else if (char === '.') atom = char
  else {
    const literal = unicode ? String.fromCodePoint(source.codePointAt(cursor.index)!) : char
    cursor.index += literal.length
    return literalChar(literal)
  }
  cursor.index += atom.length
  return nativeChar(atom, unicode)
}

function parseRepeat(cursor: Cursor): PatternNode {
  const body = parseAtom(cursor)
  const { source } = cursor
  const char = source[cursor.index]
  let min: number
  let max: number
  const counted =
    char === '{' ? nativeExec.call(COUNTED_QUANTIFIER, source.slice(cursor.index)) : null
  if (char === '*' || char === '+' || char === '?') {
    min = char === '+' ? 1 : 0
    max = char === '?' ? 1 : Number.POSITIVE_INFINITY
    cursor.index += 1
  } else if (counted) {
    min = Number(counted[1])
    max =
      counted[2] === undefined ? min : counted[3] ? Number(counted[3]) : Number.POSITIVE_INFINITY
    cursor.index += counted[0].length
  } else {
    return body
  }
  const greedy = source[cursor.index] !== '?'
  if (!greedy) cursor.index += 1
  return { kind: 'repeat', body, min, max, greedy }
}

function parseSequence(cursor: Cursor): PatternNode {
  const items: PatternNode[] = []
  const { source } = cursor
  while (
    cursor.index < source.length &&
    source[cursor.index] !== '|' &&
    source[cursor.index] !== ')'
  ) {
    items.push(parseRepeat(cursor))
  }
  return { kind: 'sequence', items }
}

function parseChoice(cursor: Cursor): PatternNode {
  const options = [parseSequence(cursor)]
  while (cursor.source[cursor.index] === '|') {
    cursor.index += 1
    options.push(parseSequence(cursor))
  }
  return options.length === 1 ? options[0]! : { kind: 'choice', options }
}

function nullable(node: PatternNode): boolean {
  switch (node.kind) {
    case 'char':
      return false
    case 'sequence':
      return node.items.every(nullable)
    case 'choice':
      return node.options.some(nullable)
    case 'repeat':
      return node.min === 0 || nullable(node.body)
    default:
      return true
  }
}

function branch(split: SplitOp, body: number, skip: number, greedy: boolean): void {
  split.first = greedy ? body : skip
  split.second = greedy ? skip : body
}

function emitRepeat(
  node: RepeatNode,
  backward: boolean,
  ops: Op[],
  slots: { count: number },
): void {
  for (let copy = 0; copy < node.min; copy += 1) emit(node.body, backward, ops, slots)
  if (node.max === Number.POSITIVE_INFINITY) {
    const slot = nullable(node.body) ? slots.count++ : null
    const loop = ops.length
    const split: SplitOp = { op: 'split', first: 0, second: 0 }
    ops.push(split)
    const body = ops.length
    if (slot !== null) ops.push({ op: 'mark', slot })
    emit(node.body, backward, ops, slots)
    if (slot !== null) ops.push({ op: 'progress', slot })
    ops.push({ op: 'jump', to: loop })
    branch(split, body, ops.length, node.greedy)
    return
  }
  // x{0,3} runs as x(?:x(?:x)?)?: once an optional copy is skipped, so are the rest.
  const optional: [SplitOp, number][] = []
  for (let copy = node.min; copy < node.max; copy += 1) {
    const split: SplitOp = { op: 'split', first: 0, second: 0 }
    ops.push(split)
    optional.push([split, ops.length])
    emit(node.body, backward, ops, slots)
  }
  for (const [split, body] of optional) branch(split, body, ops.length, node.greedy)
}

function emit(node: PatternNode, backward: boolean, ops: Op[], slots: { count: number }): void {
  switch (node.kind) {
    case 'char':
      ops.push({ op: 'char', test: node.test, backward })
      return
    case 'edge':
      ops.push({ op: 'edge', atStart: node.atStart })
      return
    case 'sequence': {
      // A look-behind matches from its end towards its start.
      const items = backward ? [...node.items].reverse() : node.items
      for (const item of items) emit(item, backward, ops, slots)
      return
    }
    case 'choice': {
      const jumps: JumpOp[] = []
      node.options.forEach((option, at) => {
        if (at === node.options.length - 1) {
          emit(option, backward, ops, slots)
          return
        }
        const split: SplitOp = { op: 'split', first: ops.length + 1, second: 0 }
        ops.push(split)
        emit(option, backward, ops, slots)
        const jump: JumpOp = { op: 'jump', to: 0 }
        ops.push(jump)
        jumps.push(jump)
        split.second = ops.length
      })
      for (const jump of jumps) jump.to = ops.length
      return
    }
    case 'look': {
      const program: Op[] = []
      emit(node.body, node.behind, program, slots)
      program.push({ op: 'match' })
      ops.push({ op: 'look', program, negate: node.negate })
      return
    }
    case 'repeat':
      emitRepeat(node, backward, ops, slots)
  }
}

const programs = new Map<string, Program>()

function compile(expression: RegExp): Program {
  const key = `${expression.flags}/${expression.source}`
  const known = programs.get(key)
  if (known) return known
  for (const flag of expression.flags) {
    if (!MODELLED_FLAGS.has(flag)) throw new NotModelled(`the flag ${flag}`, expression.source)
  }
  const cursor: Cursor = { source: expression.source, unicode: expression.unicode, index: 0 }
  const ops: Op[] = []
  emit(parseChoice(cursor), false, ops, { count: 0 })
  ops.push({ op: 'match' })
  const program = { ops, unicode: expression.unicode }
  programs.set(key, program)
  return program
}

/** The character a step forward (or back) from `at` reads, or null at the edge. */
function charAt(input: string, at: number, backward: boolean, unicode: boolean): string | null {
  if (backward ? at <= 0 : at >= input.length) return null
  if (!unicode) return input[backward ? at - 1 : at]!
  if (!backward) return String.fromCodePoint(input.codePointAt(at)!)
  const pair =
    at >= PAIR_LENGTH &&
    isTrail(input.charCodeAt(at - 1)) &&
    isLead(input.charCodeAt(at - PAIR_LENGTH))
  return input.slice(pair ? at - PAIR_LENGTH : at - 1, at)
}

interface Thread {
  readonly pc: number
  readonly at: number
  readonly marks: readonly number[]
}

/** Where a match of `ops` starting at `start` ends, or -1; every instruction run is a step. */
function run(
  ops: readonly Op[],
  input: string,
  start: number,
  unicode: boolean,
  counter: Counter,
): number {
  const pending: Thread[] = [{ pc: 0, at: start, marks: [] }]
  for (let thread = pending.pop(); thread !== undefined; thread = pending.pop()) {
    let { pc, at, marks } = thread
    for (let alive = true; alive;) {
      counter.steps += 1
      if (counter.steps > counter.budget) {
        throw new WorkBudgetExceeded(`over ${counter.budget} steps`)
      }
      const op = ops[pc]!
      switch (op.op) {
        case 'char': {
          const char = charAt(input, at, op.backward, unicode)
          alive = char !== null && op.test(char)
          if (char !== null) at += op.backward ? -char.length : char.length
          pc += 1
          break
        }
        case 'split':
          pending.push({ pc: op.second, at, marks })
          pc = op.first
          break
        case 'jump':
          pc = op.to
          break
        case 'edge':
          alive = op.atStart ? at === 0 : at === input.length
          pc += 1
          break
        case 'look':
          alive = (run(op.program, input, at, unicode, counter) === -1) === op.negate
          pc += 1
          break
        case 'mark': {
          // A copy, so the threads still pending keep the marks they were made with.
          const next = [...marks]
          next[op.slot] = at
          marks = next
          pc += 1
          break
        }
        case 'progress':
          alive = marks[op.slot] !== at
          pc += 1
          break
        case 'match':
          return at
      }
    }
  }
  return -1
}

interface Found {
  readonly index: number
  readonly end: number
}

/** The model's own search: every start position from `from` on, as V8 tries them. */
function search(program: Program, input: string, from: number, counter: Counter): Found | null {
  for (let start = from; start <= input.length;) {
    const end = run(program.ops, input, start, program.unicode, counter)
    if (end !== -1) return { index: start, end }
    const pair =
      program.unicode && isLead(input.charCodeAt(start)) && isTrail(input.charCodeAt(start + 1))
    start += pair ? PAIR_LENGTH : 1
  }
  return null
}

/**
 * Runs `action` with every regular-expression search counted by the model, and
 * returns the count. Throws `WorkBudgetExceeded` once it passes `budget`, and
 * an error when the model and V8 disagree on a match or the syntax is not modelled.
 */
export function workDuring(action: () => unknown, budget: number): Work {
  const counter: Counter = { steps: 0, budget }
  const seen = new Set<string>()
  const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
    this: RegExp,
    value: string,
  ) {
    const input = String(value)
    const program = compile(this)
    seen.add(`${this.flags}/${this.source}`)
    const from = this.global ? this.lastIndex : 0
    const found = from > input.length ? null : search(program, input, from, counter)
    const result = nativeExec.call(this, input)
    const agrees =
      found === null
        ? result === null
        : result !== null &&
          result.index === found.index &&
          result[0].length === found.end - found.index
    if (!agrees) throw new Error(`the model and V8 disagree on /${this.source}/${this.flags}`)
    return result
  })
  try {
    action()
  } finally {
    spy.mockRestore()
  }
  return { steps: counter.steps, expressions: seen.size }
}
