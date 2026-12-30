// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build, bundle } from './bundle.mjs'

const LIVE = 'https://cybond.crawfordyoung.dev'
const LOCAL = 'http://localhost:3687'
const FILES = [
  'background.js',
  'blocked.html',
  'blocked.js',
  'icons/128.png',
  'icons/16.png',
  'icons/32.png',
  'icons/48.png',
  'manifest.json',
  'options.html',
  'options.js',
  'page.css',
]

let live: Map<string, Buffer>
let dir: string
const text = (files: Map<string, Buffer>, name: string) => files.get(name)!.toString('utf8')

beforeAll(async () => {
  live = await bundle(null)
  dir = mkdtempSync(path.join(os.tmpdir(), 'cybond-extension-'))
})
afterAll(() => rmSync(dir, { recursive: true }))

describe('the shipped extension', () => {
  it('holds exactly these files', () => {
    expect([...live.keys()].sort()).toEqual(FILES)
  })

  it('knows no origin but the live app', () => {
    for (const name of FILES.filter((file) => !file.endsWith('.png'))) {
      expect(text(live, name), name).not.toMatch(/localhost|127\.0\.0\.1/)
    }
    expect(JSON.parse(text(live, 'manifest.json')).host_permissions).toEqual([`${LIVE}/*`])
    expect(text(live, 'background.js')).toContain(`var SITE_URL = "${LIVE}"`)
  })

  it('has readable scripts, with nothing of this machine in them', () => {
    const script = text(live, 'background.js')
    expect(script).toContain('function createBlocker(')
    expect(script).toContain('// extension/src/blocker.ts')
    expect(script).not.toContain(process.cwd())
    expect(script).not.toContain('.pnpm')
  })

  it('carries the validator without its messages in other languages', () => {
    expect(text(live, 'background.js')).toContain('locales/en.js')
    expect(text(live, 'background.js')).not.toContain('locales/fr.js')
  })

  it('keeps the validator out of the pages, which only draw', () => {
    expect(text(live, 'background.js')).toContain('jitless')
    expect(text(live, 'blocked.js')).not.toContain('jitless')
    expect(text(live, 'options.js')).not.toContain('jitless')
  })

  it('has no inline script, style or handler in its pages', () => {
    for (const name of ['blocked.html', 'options.html']) {
      expect(text(live, name)).not.toMatch(/<script(?![^>]* src=)|<style|\sstyle=|\son\w+=/)
    }
  })
})

describe('a build for a local app', () => {
  it('talks to that app alone, and says what it is', async () => {
    const local = await bundle(LOCAL)
    const manifest = JSON.parse(text(local, 'manifest.json'))
    expect(manifest.name).toBe('Cybond Site Blocker (http://localhost:3687)')
    expect(manifest.host_permissions).toEqual([`${LOCAL}/*`])
    expect(manifest.content_security_policy.extension_pages).toContain(`connect-src ${LOCAL};`)
    expect(manifest.key).toBe(JSON.parse(text(live, 'manifest.json')).key)
    expect(text(local, 'background.js')).toContain(`var ORIGIN = "${LOCAL}"`)
    // The names of the sign-in stay the live app's: a local app answers under them too.
    expect(text(local, 'background.js')).toContain('RESOURCE = `${SITE_URL}/api/site-blocking`')
  })
})

describe('build', () => {
  const lines: string[] = []
  const run = (...argv: string[]) => build(argv, dir, (line: string) => lines.push(line))

  it('writes the live build and its zip, the same bytes each time', async () => {
    await run()
    const archive = path.join(dir, 'cybond-site-blocker-1.0.0.zip')
    const first = readFileSync(archive)
    writeFileSync(path.join(dir, 'live', 'left-over.js'), '')
    await run()
    expect(readFileSync(archive)).toEqual(first)
    expect(readdirSync(path.join(dir, 'live'), { recursive: true })).not.toContain('left-over.js')
    expect(readFileSync(path.join(dir, 'live', 'icons/16.png'))).toEqual(live.get('icons/16.png'))
    expect(lines.at(-1)).toContain(archive)
  })

  it('writes a local build beside it, without a zip', async () => {
    await run(`--origin=${LOCAL}`)
    expect(existsSync(path.join(dir, 'local', 'manifest.json'))).toBe(true)
    expect(readdirSync(dir).filter((name) => name.endsWith('.zip'))).toHaveLength(1)
  })

  it.each([
    '--origin=https://app.example',
    '--origin=http://localhost:3000/path',
    '--origin=http://localhost.example',
    '--origin=',
    '--minify',
  ])('refuses %s', async (argument) => {
    await expect(run(argument)).rejects.toThrow('--origin=http://localhost:3000')
  })
})
