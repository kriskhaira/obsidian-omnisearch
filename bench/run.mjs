// Starts the plugin in a headless Chromium with a real, large cache, and times how long
// the app is blocked. Obsidian itself is not involved.
//
// Once, put a cache to test with in ~/.cache/omnisearch-bench (it holds the words of your
// notes, so keep it out of the repository). In Obsidian's console; freezes it for ~5 s:
//
//   const { writeFileSync } = require('fs')
//   const dir = require('os').homedir() + '/.cache/omnisearch-bench/'
//   const engine = app.plugins.plugins.omnisearch.searchEngine
//   writeFileSync(dir + 'cache.json', JSON.stringify(engine.minisearch))
//   writeFileSync(dir + 'paths.json',
//     JSON.stringify(engine.getSerializedIndexedDocuments()))
//
// Then, for a before and after:
//
//   git worktree add /tmp/before <commit> && pnpm -C /tmp/before install
//   CHROME=<chromium> OLD=/tmp/before/src node bench/run.mjs \
//     'a:build=old&phase=seed' 'a:build=old&phase=before' 'a:build=new&phase=after'
//
// Each job, <profile>:<options>, is one start of the app. Jobs with the same profile share
// their database. Options:
//   build=new    this checkout, or old: the src folder in $OLD
//   phase=seed   store the cache in the old format; any other name is a normal start
//   touched=20   notes changed since the cache was saved
//   save=400     change notes, then save
//   stop=1       unload the plugin during a save
//   crash=1      kill the app during a save
//   clear=1      clear the cache during a save, at 42 moments
//   modal=1      what the search windows say while the index loads
//   olddb=1      another connection to the old database is still open
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'
import esbuildSvelte from 'esbuild-svelte'
import { sveltePreprocess } from 'svelte-preprocess'

const WORK = path.join(os.homedir(), '.cache/omnisearch-bench')
const HERE = path.dirname(fileURLToPath(import.meta.url))
const PORT = 38217 // fixed: the database belongs to the address
const builds = { new: path.join(HERE, '../src') }
if (process.env.OLD) builds.old = process.env.OLD

for (const [name, src] of Object.entries(builds)) {
  await esbuild.build({
    entryPoints: [path.join(HERE, 'page.ts')],
    outfile: path.join(WORK, `${name}.js`),
    bundle: true,
    format: 'iife',
    logLevel: 'error',
    alias: { obsidian: path.join(HERE, 'obsidian-stub.ts'), PLUGIN: src },
    external: ['http', 'url'],
    plugins: [
      esbuildSvelte({
        compilerOptions: { css: 'injected' },
        preprocess: sveltePreprocess(),
      }),
    ],
  })
}

let finish
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost')
  const name = url.pathname.slice(1)
  if (name === 'page') {
    const build = url.searchParams.get('build')
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(`<body><script src="/${build}.js"></script>`)
  } else if (name === 'small') {
    setTimeout(() => response.end('{}'), 2)
  } else if (name === 'log') {
    let body = ''
    request.on('data', part => (body += part))
    request.on('end', () => {
      console.log(body)
      response.end()
    })
  } else if (name === 'done' || name === 'kill') {
    response.end()
    finish(name === 'kill')
  } else if (/^(cache|paths)\.json$|^(old|new)\.js$/.test(name)) {
    fs.createReadStream(path.join(WORK, name)).pipe(response)
  } else {
    response.statusCode = 404
    response.end()
  }
})
await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve))

for (const job of process.argv.slice(2)) {
  const colon = job.indexOf(':')
  console.log('---', job)
  await new Promise(resolve => {
    const chrome = spawn(
      process.env.CHROME,
      [
        '--headless',
        '--disable-gpu',
        '--no-first-run',
        '--enable-precise-memory-info',
        `--user-data-dir=${WORK}/profiles/${job.slice(0, colon)}`,
        '--js-flags=--max-old-space-size=4096',
        `http://127.0.0.1:${PORT}/page?${job.slice(colon + 1)}`,
      ],
      { stdio: 'ignore' }
    )
    chrome.on('exit', resolve)
    const tooLong = setTimeout(() => {
      console.log('no answer for 2 minutes')
      chrome.kill()
    }, 120_000)
    finish = now => {
      clearTimeout(tooLong)
      // Give the database time to reach the disk, unless the point is a crash
      setTimeout(() => chrome.kill(now ? 'SIGKILL' : 'SIGTERM'), now ? 0 : 1500)
    }
  })
}
process.exit(0)
