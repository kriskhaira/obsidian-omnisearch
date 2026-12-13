import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SearchEngine } from '../search/search-engine'
import { Query } from '../search/query'
import type { IndexedDocument } from '../globals'
import type OmnisearchPlugin from '../main'

// Deterministic words, so a failure reproduces exactly
function makeRandom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
}

function makeDocument(path: string, content: string): IndexedDocument {
  return {
    path,
    basename: path.replace(/\.md$/, ''),
    displayTitle: '',
    mtime: 0,
    content,
    aliases: '',
    tags: [],
    unmarkedTags: [],
    headings1: '',
    headings2: '',
    headings3: '',
  }
}

function makeEngine(documents: Map<string, IndexedDocument>): SearchEngine {
  const plugin = {
    settings: {
      fuzziness: '0',
      recencyBoost: '0',
      hideExcluded: false,
      downrankedFoldersFilters: [],
      weightCustomProperties: [],
      displayTitle: '',
      ignoreDiacritics: true,
      ignoreArabicDiacritics: false,
      splitCamelCase: false,
      tokenizeUrls: false,
    },
    app: {
      metadataCache: { getCache: () => null },
      vault: { getAbstractFileByPath: () => ({}) },
    },
    documentsRepository: {
      getDocument: async (path: string) => documents.get(path),
    },
    getChsSegmenter: () => undefined,
  } as unknown as OmnisearchPlugin
  return new SearchEngine(plugin)
}

type MiniSearchInternals = {
  dirtCount: number
  dirtFactor: number
  isVacuuming: boolean
  vacuum: () => Promise<void>
  _currentVacuum: Promise<void> | null
}

function internals(engine: SearchEngine): MiniSearchInternals {
  return (engine as unknown as { minisearch: MiniSearchInternals }).minisearch
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await new Promise(resolve => window.setTimeout(resolve, 5))
  }
}

async function searchPaths(
  engine: SearchEngine,
  text: string
): Promise<string[]> {
  const query = new Query(text, {
    ignoreDiacritics: true,
    ignoreArabicDiacritics: false,
  })
  const results = await engine.search(query, { prefixLength: 99 })
  return results.map(r => r.id).sort()
}

const LETTERS = 'abcdefghijklmnopqrstuvwxy'.split('')

describe('SearchEngine index vacuum', () => {
  const rejections: unknown[] = []
  const onRejection = (reason: unknown): void => {
    rejections.push(reason)
  }

  beforeEach(() => {
    rejections.length = 0
    process.on('unhandledRejection', onRejection)
  })

  afterEach(() => {
    process.off('unhandledRejection', onRejection)
  })

  // minisearch#316: MiniSearch's automatic vacuum walks the index in batches.
  // A note re-added between two batches can split a tree edge the walk has not
  // reached yet, and the walk dies with "Cannot read properties of undefined
  // (reading 'keys')". The failed vacuum stays current, so no vacuum runs again
  // and dead entries pile up until Obsidian restarts.
  it('keeps vacuuming when edited notes are re-indexed', async () => {
    const random = makeRandom(7)
    const fillerWord = (): string => {
      let word = 'z'
      for (let i = 0; i < 7; i++)
        word += 'abcdefghijklmnopqrstuvwxyz'[Math.floor(random() * 26)]
      return word
    }
    const documents = new Map<string, IndexedDocument>()
    // Long top-level edges (aqqqq … yqqqq) that a later word can split
    documents.set(
      'edges.md',
      makeDocument('edges.md', LETTERS.map(c => `${c}qqqq`).join(' '))
    )
    // >1000 terms under "z", so the vacuum yields while those edges are still ahead of it
    const fillers = Array.from({ length: 100 }, (_, i) => `filler-${i}.md`)
    for (const path of fillers) {
      documents.set(
        path,
        makeDocument(path, Array.from({ length: 20 }, fillerWord).join(' '))
      )
    }
    const engine = makeEngine(documents)
    await engine.addFromPaths(['edges.md', ...fillers])

    // 20 notes are edited: they now hold words that split the long edges
    const edited = fillers.slice(0, 20)
    for (const path of edited) {
      documents.set(
        path,
        makeDocument(path, LETTERS.map(c => `${c}qrst`).join(' '))
      )
    }
    await engine.addFromPaths(edited)
    await engine.vacuumIfDirty()

    expect(rejections).toEqual([])
    const minisearch = internals(engine)
    expect(minisearch.isVacuuming).toBe(false)
    expect(minisearch.dirtCount).toBe(0)
    expect(await searchPaths(engine, 'aqqqq')).toEqual(['edges.md'])
    expect(await searchPaths(engine, 'aqrst')).toEqual([...edited].sort())
  })

  it('re-indexes the same notes from two overlapping refreshes', async () => {
    const documents = new Map<string, IndexedDocument>()
    const paths = Array.from({ length: 30 }, (_, i) => `note-${i}.md`)
    for (const path of paths) documents.set(path, makeDocument(path, 'first'))
    const engine = makeEngine(documents)
    await engine.addFromPaths(paths)

    for (const path of paths) documents.set(path, makeDocument(path, 'second'))
    // A window blur arriving while a rename is still indexing
    await Promise.all([
      engine.addFromPaths(paths.slice(0, 20)),
      engine.addFromPaths(paths.slice(10)),
    ])
    await engine.vacuumIfDirty()

    expect(rejections).toEqual([])
    expect(await searchPaths(engine, 'second')).toEqual([...paths].sort())
    expect(await searchPaths(engine, 'first')).toEqual([])
    expect(internals(engine).dirtCount).toBe(0)
  })

  it('vacuums after notes are deleted, with no add to trigger it', async () => {
    const documents = new Map<string, IndexedDocument>()
    const paths = Array.from({ length: 50 }, (_, i) => `note-${i}.md`)
    for (const path of paths) documents.set(path, makeDocument(path, 'gamma'))
    const engine = makeEngine(documents)
    await engine.addFromPaths(paths)

    engine.removeFromPaths(paths.slice(0, 30))
    await settle()

    expect(internals(engine).dirtCount).toBe(0)
    expect(await searchPaths(engine, 'gamma')).toEqual(paths.slice(30).sort())
  })

  it('vacuums after the last of two back-to-back adds', async () => {
    const documents = new Map<string, IndexedDocument>()
    const clean = Array.from({ length: 10 }, (_, i) => `new-${i}.md`)
    const edited = Array.from({ length: 50 }, (_, i) => `note-${i}.md`)
    for (const path of edited) documents.set(path, makeDocument(path, 'delta'))
    const engine = makeEngine(documents)
    await engine.addFromPaths(edited)

    for (const path of clean) documents.set(path, makeDocument(path, 'delta'))
    for (const path of edited)
      documents.set(path, makeDocument(path, 'epsilon'))
    // The first add dirties nothing; only the second re-indexes (and discards)
    const first = engine.addFromPaths(clean)
    const second = engine.addFromPaths(edited)
    await Promise.all([first, second])
    await settle()

    expect(internals(engine).dirtCount).toBe(0)
    expect(await searchPaths(engine, 'epsilon')).toEqual([...edited].sort())
  })

  it('clears a jammed vacuum and recovers from a failed one', async () => {
    const documents = new Map<string, IndexedDocument>()
    const paths = Array.from({ length: 50 }, (_, i) => `note-${i}.md`)
    for (const path of paths)
      documents.set(path, makeDocument(path, 'alpha beta'))
    const engine = makeEngine(documents)
    await engine.addFromPaths(paths)
    await engine.vacuumIfDirty() // drain the queue before staging the jam
    engine.removeFromPaths(paths.slice(0, 30))
    const minisearch = internals(engine)

    // The state minisearch#316 leaves behind: a rejected vacuum still marked current
    const jammed = Promise.reject(new TypeError('broken iterator'))
    jammed.catch(() => undefined)
    minisearch._currentVacuum = jammed
    expect(minisearch.isVacuuming).toBe(true)

    // A vacuum that fails must not reject, nor block the next one
    const realVacuum = minisearch.vacuum.bind(minisearch)
    minisearch.vacuum = () => Promise.reject(new TypeError('broken iterator'))
    await expect(engine.vacuumIfDirty()).resolves.toBeUndefined()
    minisearch.vacuum = realVacuum

    await engine.vacuumIfDirty()
    expect(minisearch.isVacuuming).toBe(false)
    expect(minisearch.dirtCount).toBe(0)
  })
})
