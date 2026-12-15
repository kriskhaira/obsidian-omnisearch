import { describe, expect, it, vi } from 'vitest'
import type { TAbstractFile } from 'obsidian'
import { NotesIndexer } from '../notes-indexer'
import { SearchEngine } from '../search/search-engine'
import { Query } from '../search/query'
import type { IndexedDocument } from '../globals'
import type OmnisearchPlugin from '../main'

vi.mock('../main', () => ({ default: class {} }))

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

// A vault of notes: path -> content
function setup(vault: Map<string, string>) {
  const read = async (path: string): Promise<IndexedDocument> =>
    makeDocument(path, vault.get(path) ?? '')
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
    documentsRepository: { addDocument: read, getDocument: read },
    getChsSegmenter: () => undefined,
  } as unknown as OmnisearchPlugin
  const engine = new SearchEngine(plugin)
  const indexer = new NotesIndexer(plugin)
  Object.assign(plugin, { searchEngine: engine, notesIndexer: indexer })

  const search = async (text: string): Promise<string[]> => {
    const query = new Query(text, {
      ignoreDiacritics: true,
      ignoreArabicDiacritics: false,
    })
    const results = await engine.search(query, { prefixLength: 99 })
    return results.map(r => r.id).sort()
  }
  return { engine, indexer, search }
}

// Obsidian hands out a new TFile when a note is deleted and created again
const file = (path: string): TAbstractFile => ({ path }) as TAbstractFile

describe('NotesIndexer.refreshIndex', () => {
  // A tool that saves a note by replacing the file flags the same path twice, as two
  // TFile objects. The second copy made MiniSearch throw "cannot discard document", and
  // every note flagged after it was missing from the search results.
  it('indexes every flagged note when one path is flagged twice', async () => {
    const vault = new Map<string, string>([
      ['first.md', 'old'],
      ['twice.md', 'old'],
      ['last.md', 'old'],
    ])
    const { engine, indexer, search } = setup(vault)
    await engine.addFromPaths([...vault.keys()])

    vault.set('first.md', 'rattan')
    vault.set('twice.md', 'rattan')
    vault.set('last.md', 'rattan')
    indexer.flagNoteForReindex(file('first.md'))
    indexer.flagNoteForReindex(file('twice.md'))
    indexer.flagNoteForReindex(file('twice.md'))
    indexer.flagNoteForReindex(file('last.md'))
    await indexer.refreshIndex()

    expect(await search('rattan')).toEqual(['first.md', 'last.md', 'twice.md'])
    expect(await search('old')).toEqual([])
  })

  it('drops a flagged note that was deleted since', async () => {
    const vault = new Map<string, string>([['gone.md', 'rattan']])
    const { engine, indexer, search } = setup(vault)
    await engine.addFromPaths(['gone.md'])
    indexer.flagNoteForReindex(file('gone.md'))
    vault.delete('gone.md')
    await indexer.refreshIndex()

    expect(await search('rattan')).toEqual([])
  })

  // Sync and some editors save a note by deleting it and creating it again
  it('keeps a note that is created again during the refresh', async () => {
    const vault = new Map<string, string>([
      ['back.md', 'old'],
      ['other.md', 'old'],
    ])
    const { engine, indexer, search } = setup(vault)
    await engine.addFromPaths([...vault.keys()])
    indexer.flagNoteForReindex(file('back.md'))
    indexer.flagNoteForReindex(file('other.md'))

    vault.delete('back.md')
    const refresh = indexer.refreshIndex()
    vault.set('back.md', 'rattan')
    await engine.addFromPaths(['back.md'])
    await refresh

    expect(await search('rattan')).toEqual(['back.md'])
  })
})

describe('SearchEngine.addFromPaths', () => {
  it('accepts the same path twice', async () => {
    const vault = new Map<string, string>([['a.md', 'rattan']])
    const { engine, search } = setup(vault)
    await engine.addFromPaths(['a.md', 'a.md'])
    await engine.addFromPaths(['a.md', 'a.md'])
    expect(await search('rattan')).toEqual(['a.md'])

    engine.removeFromPaths(['a.md', 'a.md'])
    expect(await search('rattan')).toEqual([])
  })
})
