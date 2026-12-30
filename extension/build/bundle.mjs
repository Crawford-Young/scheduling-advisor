import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import * as esbuild from 'esbuild'
import { zip } from './zip.mjs'

// Turns extension/src and extension/static into the folder a browser loads. The
// scripts are bundled, not minified, so whoever reviews the shipped files can
// read them. Nothing of the machine or the moment goes in: the same source
// gives the same bytes.

const EXTENSION = path.resolve(import.meta.dirname, '..')
const STATIC = path.join(EXTENSION, 'static')
const SCRIPTS = ['background', 'blocked', 'options']
/** Matches minimum_chrome_version in static/manifest.json. */
const TARGET = 'chrome120'
const LIVE_ORIGIN = 'https://cybond.crawfordyoung.dev'
const LOCAL_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/
const ORIGIN_FLAG = '--origin='
const USAGE = 'Usage: node extension/build.mjs [--origin=http://localhost:3000] (a local app only)'

/**
 * Swaps src/origin.ts, the one place the app's origin is read from.
 * @param {string} origin
 * @returns {esbuild.Plugin}
 */
const originPlugin = (origin) => ({
  name: 'origin',
  setup(builder) {
    builder.onLoad({ filter: /[\\/]extension[\\/]src[\\/]origin\.ts$/ }, () => ({
      contents: `export const ORIGIN = ${JSON.stringify(origin)}`,
    }))
  },
})

/** Zod carries its messages in some fifty languages, and the extension shows none of them. */
/** @type {esbuild.Plugin} */
const englishPlugin = {
  name: 'english',
  setup(builder) {
    builder.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, (file) => ({
      contents: "export { default as en } from './en.js'",
      resolveDir: path.dirname(file.path),
    }))
  },
}

/**
 * The extension's files by name: for the live app when `origin` is null, else
 * for the local app there.
 * @param {string | null} origin
 * @returns {Promise<Map<string, Buffer>>}
 */
export async function bundle(origin) {
  const files = new Map()
  for (const entry of await readdir(STATIC, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    files.set(path.relative(STATIC, file).split(path.sep).join('/'), await readFile(file))
  }
  if (origin !== null) {
    const live = JSON.parse(files.get('manifest.json').toString())
    const local = JSON.stringify({ ...live, name: `${live.name} (${origin})` }, null, 2)
    files.set('manifest.json', Buffer.from(local.replaceAll(LIVE_ORIGIN, origin)))
  }
  const { outputFiles } = await esbuild.build({
    absWorkingDir: path.dirname(EXTENSION),
    entryPoints: SCRIPTS.map((name) => `extension/src/${name}.ts`),
    outdir: 'extension/dist',
    bundle: true,
    write: false,
    format: 'iife',
    target: TARGET,
    charset: 'utf8',
    // Package paths as the lockfile's flat links name them, not where a machine keeps them.
    preserveSymlinks: true,
    logLevel: 'error',
    plugins: [englishPlugin, ...(origin === null ? [] : [originPlugin(origin)])],
  })
  for (const { path: file, contents } of outputFiles) {
    files.set(path.basename(file), Buffer.from(contents))
  }
  return files
}

/** @param {readonly string[]} argv */
function originOf(argv) {
  if (argv.length === 0) return null
  const origin = argv[0].startsWith(ORIGIN_FLAG) ? argv[0].slice(ORIGIN_FLAG.length) : ''
  if (argv.length > 1 || !LOCAL_ORIGIN.test(origin)) throw new Error(USAGE)
  return origin
}

/**
 * Writes `<dir>/live` and its zip, or `<dir>/local` for a local app. A local
 * build gets no zip, so the archive is always the live one.
 * @param {readonly string[]} argv
 * @param {string} dir
 * @param {(line: string) => void} out
 */
export async function build(argv, dir, out) {
  const origin = originOf(argv)
  const files = await bundle(origin)
  const folder = path.join(dir, origin === null ? 'live' : 'local')
  await rm(folder, { recursive: true, force: true })
  for (const [name, bytes] of files) {
    const file = path.join(folder, name)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, bytes)
  }
  out(`Load unpacked: ${folder}`)
  if (origin !== null) return
  const { version } = JSON.parse(files.get('manifest.json').toString())
  const archive = path.join(dir, `cybond-site-blocker-${version}.zip`)
  await writeFile(archive, zip(files))
  out(`Zip: ${archive}`)
}
