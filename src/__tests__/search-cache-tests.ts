import { describe, expect, it, vi } from 'vitest'
import { SearchEngine } from '../search/search-engine'
import { Query } from '../search/query'
import type { SearchCache } from '../database'
import type { IndexedDocument } from '../globals'
import type { IndexChunk } from '../search/index-format'
import type OmnisearchPlugin from '../main'

vi.mock('../main', () => ({ default: class {} }))

function makeDocument(path: string, content: string): IndexedDocument {
  return {
    path,
    basename: path.replace(/\.md$/, ''),
    displayTitle: '',
    mtime: 7,
    content,
    aliases: '',
    tags: [],
    unmarkedTags: [],
    headings1: '',
    headings2: '',
    headings3: '',
  }
}

type Vault = Map<string, string>

/** An engine over a vault of notes (path -> content), and what its database holds */
function makeEngine(vault: Vault, cache: SearchCache | null = null) {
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
      vault: {
        getAbstractFileByPath: (path: string) =>
          vault.has(path) ? { path } : null,
      },
    },
    documentsRepository: {
      getDocument: async (path: string) =>
        makeDocument(path, vault.get(path) ?? ''),
    },
    embedsRepository: { loadFromCache: async () => undefined },
    database: { readSearchCache: async () => cache },
    getChsSegmenter: () => undefined,
  } as unknown as OmnisearchPlugin
  return new SearchEngine(plugin)
}

async function search(engine: SearchEngine, text: string): Promise<string[]> {
  const query = new Query(text, {
    ignoreDiacritics: true,
    ignoreArabicDiacritics: false,
  })
  const results = await engine.search(query, { prefixLength: 99 })
  return results.map(r => r.id).sort()
}

/** What Database.writeSearchCache() stores */
async function save(
  engine: SearchEngine,
  betweenChunks: () => unknown = () => undefined
): Promise<SearchCache> {
  const chunks: IndexChunk[] = []
  await engine.runExclusive(async () => {
    const pending = engine.getIndexChunks()
    await betweenChunks()
    for await (const chunk of pending) {
      chunks.push(chunk)
      await betweenChunks()
    }
  })
  return {
    date: '2026-12-15T12:00:00.000Z',
    data: engine.getIndexHeader(),
    paths: engine.getSerializedIndexedDocuments(),
    chunks,
  }
}

const VAULT: Vault = new Map([
  ['a.md', 'rattan chair'],
  ['b.md', 'rattan table'],
  ['c.md', 'teak table'],
])

describe('SearchEngine cache', () => {
  it('finds the same notes after a restart', async () => {
    const before = makeEngine(VAULT)
    await before.addFromPaths([...VAULT.keys()])

    const after = makeEngine(VAULT, await save(before))
    expect(await after.loadCache()).toEqual({
      savedAt: Date.UTC(2026, 11, 15, 12),
      outdated: false,
    })
    expect(await search(after, 'rattan')).toEqual(['a.md', 'b.md'])
    expect(await search(after, 'table')).toEqual(['b.md', 'c.md'])
    const files = [...VAULT.keys()].map(path => ({ path, mtime: 7 }))
    expect(after.getDocumentsToReindex(files)).toEqual({
      toAdd: [],
      toRemove: [],
    })
  })

  it.each([
    ['a JSON string', (header: string) => header],
    ['an object', (header: string) => JSON.parse(header) as never],
  ])('loads a cache saved by an older version as %s', async (_, toData) => {
    const before = makeEngine(VAULT)
    await before.addFromPaths([...VAULT.keys()])
    const saved = await save(before)
    const { minisearch } = before as unknown as { minisearch: unknown }

    const after = makeEngine(VAULT, {
      ...saved,
      data: toData(JSON.stringify(minisearch)),
      chunks: null,
    })
    expect((await after.loadCache())?.outdated).toBe(true)
    expect(await search(after, 'rattan')).toEqual(['a.md', 'b.md'])
  })

  it('starts empty, and still works, when the cache is damaged', async () => {
    const error = vi.spyOn(console, 'error').mockReturnValue()
    const engine = makeEngine(VAULT, {
      date: '',
      paths: [],
      data: '{"broken',
      chunks: [],
    })
    expect(await engine.loadCache()).toBeNull()
    expect(error).toHaveBeenCalled()
    await engine.addFromPaths(['a.md'])
    expect(await search(engine, 'rattan')).toEqual(['a.md'])
  })

  it('leaves out a note that is deleted during the save', async () => {
    const before = makeEngine(VAULT)
    await before.addFromPaths([...VAULT.keys()])
    let deleted = false
    const saved = await save(before, async () => {
      if (deleted) return
      deleted = true
      before.removeFromPaths(['b.md'])
      // Meets the deleted note's entries while the save walks the index
      await search(before, 'rattan')
    })

    const after = makeEngine(VAULT, saved)
    await after.loadCache()
    expect(await search(after, 'rattan')).toEqual(['a.md'])
    expect(await search(after, 'table')).toEqual(['c.md'])
  })

  // MiniSearch deletes a discarded note's entries when a search meets them, which can
  // break the vacuum or the save that is walking the index at that moment
  it('does not change the index tree while searching', async () => {
    const engine = makeEngine(VAULT)
    await engine.addFromPaths([...VAULT.keys()])
    engine.removeFromPaths(['c.md'])
    const { _index } = (
      engine as unknown as { minisearch: { _index: Map<string, unknown> } }
    ).minisearch
    expect(_index.has('teak')).toBe(true)
    expect(await search(engine, 'teak')).toEqual([])
    expect(_index.has('teak')).toBe(true)
  })

  it('lists the notes changed since the last save', async () => {
    const engine = makeEngine(VAULT)
    await engine.addFromPaths(['a.md', 'b.md'])
    await engine.addFromPaths(['a.md'])
    engine.removeFromPaths(['b.md', 'never-indexed.md'])
    expect([...engine.unsavedPaths].sort()).toEqual(['a.md', 'b.md'])
  })
})
