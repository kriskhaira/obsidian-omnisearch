/* eslint-disable */
// @ts-nocheck - PLUGIN is the src folder of the build under test, see run.mjs
import { TFile } from 'obsidian'
import Dexie from 'PLUGIN/../node_modules/dexie'
import { mount } from 'PLUGIN/../node_modules/svelte'
import ModalInFile from 'PLUGIN/components/ModalInFile.svelte'
import ModalVault from 'PLUGIN/components/ModalVault.svelte'
import OmnisearchPlugin from 'PLUGIN/main'
import { Query } from 'PLUGIN/search/query'

const options = new URLSearchParams(location.search)
const phase = options.get('phase')
const DB = 'omnisearch/cache/bench'

const log = (...parts) =>
  fetch('/log', {
    method: 'POST',
    body: [phase, ...parts]
      .map(part => (typeof part === 'string' ? part : JSON.stringify(part)))
      .join(' '),
  })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** The longest time in which nothing else could run, such as a key press */
function watchBlocks() {
  let last = performance.now()
  let longest = 0
  const timer = setInterval(() => {
    const now = performance.now()
    longest = Math.max(longest, now - last)
    last = now
  }, 0)
  return () => {
    clearInterval(timer)
    return Math.round(Math.max(longest, performance.now() - last))
  }
}

/** The cache as version 10 of the database had it: one JSON string */
async function seed(paths) {
  const data = await (await fetch('/cache.json')).text()
  const request = indexedDB.open(DB, 100)
  await new Promise((resolve, reject) => {
    request.onupgradeneeded = () => {
      const db = request.result
      db.createObjectStore('searchHistory', {
        keyPath: 'id',
        autoIncrement: true,
      })
      db.createObjectStore('minisearch', { keyPath: 'date' })
      db.createObjectStore('embeds', { keyPath: 'embedded' })
    }
    request.onsuccess = resolve
    request.onerror = reject
  })
  const stores = ['minisearch', 'searchHistory']
  const write = request.result.transaction(stores, 'readwrite')
  write.objectStore('minisearch').add({
    date: new Date().toISOString(),
    paths,
    data,
  })
  write.objectStore('searchHistory').add({ query: 'kept history' })
  await new Promise((resolve, reject) => {
    write.oncomplete = resolve
    write.onerror = reject
  })
  await log('characters:', data.length)
}

async function start(paths) {
  window.notices = []
  window.settingsSaves = 0
  window.pluginSettings = { simpleSearch: true, fuzziness: '0' }
  window.activeDocument = { hasFocus: () => false }
  window.activeWindow = window

  const touched = Number(options.get('touched'))
  const files = new Map()
  paths.forEach(({ path, mtime }, i) => {
    const file = new TFile()
    file.path = path
    file.basename = path.split('/').pop().replace(/\.md$/, '')
    file.stat = { mtime: i < touched ? mtime + 1 : mtime }
    files.set(path, file)
  })
  const handlers = {}
  let onLayoutReady
  const app = {
    appId: 'bench',
    loadLocalStorage: () => null,
    plugins: { plugins: {} },
    vault: {
      configDir: '.obsidian',
      getFiles: () => [...files.values()],
      getAbstractFileByPath: path => files.get(path) ?? null,
      cachedRead: async () => 'changednote with a few words',
      getConfig: () => false,
      getName: () => 'bench',
      on: (event, handler) => (handlers[event] = handler),
      adapter: { exists: async () => false },
    },
    workspace: {
      onLayoutReady: callback => (onLayoutReady = callback),
      getActiveViewOfType: () => null,
    },
    metadataCache: {
      getFileCache: () => null,
      getCache: () => null,
      isUserIgnored: () => false,
      getFirstLinkpathDest: () => null,
    },
  }
  if (options.get('olddb')) {
    const old = new Dexie(DB)
    old.version(10).stores({
      searchHistory: '++id',
      minisearch: 'date',
      embeds: 'embedded',
    })
    await old.open()
  }

  // Obsidian loads its plugins one after the other, and waits for each onload()
  let since = performance.now()
  let blocks = watchBlocks()
  const plugin = new OmnisearchPlugin(app, { id: 'omnisearch' })
  app.plugins.plugins.omnisearch = plugin
  await plugin.onload()
  const onload = Math.round(performance.now() - since)
  const others = []
  for (let i = 0; i < 19; i++) {
    const before = performance.now()
    await (await fetch('/small')).json()
    await sleep(15)
    others.push(Math.round(performance.now() - before))
  }
  await log(
    `start: ${Math.round(performance.now() - since)} ms, longest block ${blocks()} ms,`,
    `onload ${onload} ms, slowest of the 19 other plugins ${Math.max(...others)} ms`
  )

  since = performance.now()
  blocks = watchBlocks()
  let usable
  window.omnisearch.registerOnIndexed(
    () => (usable = `${Math.round(performance.now() - since)} ms`)
  )
  const ready = onLayoutReady()
  if (options.get('modal')) await lookAtModals(plugin, paths, ready)
  await ready
  await log(
    `layout ready: search usable after ${usable}, longest block ${blocks()} ms,`,
    `heap ${Math.round(performance.memory.usedJSHeapSize / 1e6)} MB, notices`,
    window.notices,
    `settings saves ${window.settingsSaves}`
  )
  const hits = async text => {
    const query = new Query(text, {
      ignoreDiacritics: true,
      ignoreArabicDiacritics: false,
    })
    return (await plugin.searchEngine.search(query, { prefixLength: 3 })).length
  }
  const { documentCount, termCount } = plugin.searchEngine.minisearch
  await log('index:', { documentCount, termCount }, 'hits:', {
    meeting: await hits('meeting'),
    changednote: await hits('changednote'),
  })
  if (!plugin.cacheSaver) return

  const { database } = plugin
  const stored = async () => {
    const [cache] = await database.minisearch.toArray()
    return {
      date: cache?.date,
      chunks: cache?.chunks?.length,
      chunksStored: await database.indexChunks.count(),
      history: (await database.searchHistory.toArray()).map(h => h.query),
    }
  }
  await log('database:', await stored())
  const save = Number(options.get('save'))
  if (save) {
    for (const { path } of paths.slice(1000, 1000 + save)) {
      files.get(path).stat = { mtime: Date.now() }
      handlers.modify(files.get(path))
    }
    since = performance.now()
    blocks = watchBlocks()
    await plugin.cacheSaver.saveIfDue()
    await log(
      `save after ${save} changes: ${Math.round(performance.now() - since)} ms,`,
      `longest block ${blocks()} ms,`,
      await stored()
    )
  }
  if (options.get('clear')) {
    // Clear the cache at every moment of a save: nothing of it may come back
    const CacheSaver = plugin.cacheSaver.constructor
    const { transaction } = database
    for (let wait = 0; wait <= 1025; wait += 25) {
      let cleared
      if (wait > 1000) {
        // The last moment: while the swap of old and new cache waits for its turn
        database.transaction = function (...args) {
          database.transaction = transaction
          cleared = database.clearCache()
          return transaction.apply(database, args)
        }
        await plugin.cacheSaver.save()
        await cleared
      } else {
        const saving = plugin.cacheSaver.save()
        await sleep(wait)
        await database.clearCache()
        await saving
      }
      const left = await stored()
      if (left.date || left.chunksStored || (await database.embeds.count())) {
        await log(`LEFT BEHIND when cleared after ${wait} ms:`, left)
      }
      plugin.cacheSaver = new CacheSaver(plugin)
      plugin.cacheSaver.start(0)
    }
    await log('cleared at 42 moments of a save')
  }
  if (options.get('stop')) {
    const saving = plugin.cacheSaver.save()
    await sleep(250)
    plugin.onunload()
    await saving
    await log('unloaded during a save:', await stored())
  }
  if (options.get('crash')) {
    void plugin.cacheSaver.save()
    await sleep(250)
    await log('about to crash during a save:', await stored())
    await fetch('/kill')
    await sleep(60_000)
  }
}

async function lookAtModals(plugin, paths, ready) {
  const modals = [
    ['vault, hits', ModalVault, { previousQuery: 'meeting' }],
    ['vault, no hits', ModalVault, { previousQuery: 'qqqqzzzz' }],
    [
      'in file',
      ModalInFile,
      { previousQuery: 'qqqqzzzz', singleFilePath: paths[0].path },
    ],
  ].map(([name, component, props]) => {
    const target = document.createElement('div')
    document.body.append(target)
    mount(component, {
      target,
      props: { plugin, modal: { close() {} }, ...props },
    })
    return { name, target }
  })
  const look = async when => {
    for (const { name, target } of modals) {
      const text = target.innerText
        .split('↑↓')[0]
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100)
      const results = target.querySelectorAll(
        '.suggestion-item, [data-result-id]'
      )
      await log(`modal (${name}) ${when}: "${text}", ${results.length} results`)
    }
  }
  await sleep(60)
  await look('while loading')
  await ready
  await sleep(300)
  await look('when ready')
}

async function main() {
  try {
    const paths = await (await fetch('/paths.json')).json()
    await (phase === 'seed' ? seed(paths) : start(paths))
  } catch (e) {
    await log('ERROR', String(e.stack ?? e))
  }
  await fetch('/done')
}
void main()
