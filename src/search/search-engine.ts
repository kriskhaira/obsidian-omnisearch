import MiniSearch, { type Options } from 'minisearch'
import {
  RecencyCutoff,
  type DocumentRef,
  type IndexedDocument,
  type ResultNote,
} from '../globals'

import {
  chunkArray,
  countError,
  getExtension,
  logVerbose,
  normalizeExactMatchContent,
  removeDiacritics,
} from '../tools/utils'
import { Notice } from 'obsidian'
import type { Query } from './query'
import { sortBy } from 'es-toolkit/compat'
import type OmnisearchPlugin from '../main'
import { Tokenizer } from './tokenizer'
import type { SearchCache } from '../database'
import {
  readIndex,
  writeIndexChunks,
  writeIndexHeader,
  type IndexChunk,
} from './index-format'

// Same thresholds as MiniSearch's own autoVacuum defaults
const VACUUM_MIN_DIRT_COUNT = 20
const VACUUM_MIN_DIRT_FACTOR = 0.1
// ~2,000 terms take ~10 ms, so each batch stays under a frame
const VACUUM_OPTIONS = { batchSize: 2000, batchWait: 5 }

/**
 * MiniSearch keeps a failed vacuum as its current one, which blocks every later
 * vacuum (minisearch#316). Clear it so the next vacuum can run.
 */
function clearVacuumState(minisearch: MiniSearch): void {
  const state = minisearch as unknown as {
    _currentVacuum: Promise<void> | null
    _enqueuedVacuum: Promise<void> | null
  }
  state._currentVacuum = null
  state._enqueuedVacuum = null
}

/**
 * A search that meets a discarded document's entry deletes it on the spot, which can
 * break a vacuum or a save that is walking the index at that moment. Leave those entries
 * to the vacuum, so that only the tasks of the index queue change the index tree.
 */
function leaveCleanupToVacuum(minisearch: MiniSearch): void {
  const methods = minisearch as unknown as { removeTerm: () => void }
  methods.removeTerm = () => undefined
}

/**
 * Minisearch types `SearchResult.id` as `any`, but Omnisearch always uses note
 * paths (strings) as document ids. Narrow it so that it can be used without
 * unsafe casts.
 */
type SearchResultWithPath = {
  id: string
  score: number
  terms: string[]
  queryTerms: string[]
  match: Record<string, string[]>
  tags?: string[]
  isEmbed?: boolean
  [key: string]: unknown
}

export class SearchEngine {
  private tokenizer: Tokenizer
  private minisearch: MiniSearch
  /** Map<path, mtime> */
  private indexedDocuments: Map<string, number> = new Map()
  /** Notes indexed or removed since the cache was last saved */
  public readonly unsavedPaths = new Set<string>()

  // private previousResults: SearchResult[] = []
  // private previousQuery: Query | null = null

  constructor(protected plugin: OmnisearchPlugin) {
    this.tokenizer = new Tokenizer(plugin)
    this.minisearch = new MiniSearch(this.getOptions())
    leaveCleanupToVacuum(this.minisearch)
  }

  private preload: Promise<SearchCache | null> | null = null

  /**
   * Read the cache now, from onload, so it is there by layoutReady: right after layout,
   * other plugins (e.g. Dataview reading 33k cache entries) flood IndexedDB, which made
   * this read 4-10 s slower. Only read it: rebuilding the index here would hold up the
   * start of Obsidian, and loadCache() can do it once the notes are on the screen.
   */
  startPreload(): void {
    this.preload = (async () => {
      await this.plugin.embedsRepository.loadFromCache()
      return this.plugin.database.readSearchCache()
    })()
  }

  /**
   * Rebuild the index from the cache, in short time slices
   * @returns null if there is no usable cache
   */
  async loadCache(): Promise<{ savedAt: number; outdated: boolean } | null> {
    if (!this.preload) this.startPreload()
    const cache = await this.preload
    this.preload = null
    if (!cache) {
      console.debug('Omnisearch - No cache found')
      return null
    }
    const outdated = !cache.chunks
    let minisearch: MiniSearch<IndexedDocument>
    try {
      minisearch = await this.readCachedIndex(cache)
    } catch (e) {
      console.error('Omnisearch - The cache is damaged, indexing again', e)
      return null
    }
    leaveCleanupToVacuum(minisearch)
    // Swap inside the queue, so no add or vacuum straddles the two instances
    await this.enqueue(async () => {
      this.minisearch = minisearch
      this.indexedDocuments = new Map(cache.paths.map(o => [o.path, o.mtime]))
    })
    return { savedAt: Date.parse(cache.date) || 0, outdated }
  }

  private readCachedIndex(
    cache: SearchCache
  ): Promise<MiniSearch<IndexedDocument>> {
    const { data, chunks } = cache
    const options = this.getOptions()
    if (chunks) return readIndex(data as string, chunks, options)
    // A cache from an older version, read once and then saved in the new format.
    // Slow (~30 s on a large vault), but it hardly freezes the app
    return typeof data === 'string'
      ? MiniSearch.loadJSONAsync(data, options)
      : MiniSearch.loadJSAsync(data, options)
  }

  /**
   * Returns the list of documents that need to be reindexed or removed,
   * either because they are new, have been modified, or have been deleted
   * @param docs
   */
  getDocumentsToReindex(docs: DocumentRef[]): {
    toAdd: DocumentRef[]
    toRemove: DocumentRef[]
  } {
    const docsMap = new Map(docs.map(d => [d.path, d.mtime]))

    const toAdd = docs.filter(
      d =>
        !this.indexedDocuments.has(d.path) ||
        this.indexedDocuments.get(d.path) !== d.mtime
    )

    const toRemove = [...this.indexedDocuments]
      .filter(
        ([path, mtime]) => !docsMap.has(path) || docsMap.get(path) !== mtime
      )
      .map(o => ({ path: o[0], mtime: o[1] }))
    return { toAdd, toRemove }
  }

  /**
   * Index writes (adds and vacuums) run one at a time, in call order.
   *
   * MiniSearch's automatic vacuum starts from inside discard() and walks the index
   * in batches; a document added between two batches can break its tree iterator
   * ("Cannot read properties of undefined (reading 'keys')", minisearch#316). The
   * rejected vacuum then stays set as the current one, so no vacuum ever runs again
   * and the entries of every re-indexed note pile up until Obsidian restarts (41 %
   * of a 1.18M-term index after 8 days), and the cache saves them too. So
   * autoVacuum is off, and vacuumIfDirty() runs here, never beside an add.
   */
  private indexQueue: Promise<void> = Promise.resolve()

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.indexQueue.then(task, task)
    this.indexQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  /**
   * Run a task that must not overlap an index write, e.g. serializing the index
   */
  public runExclusive<T>(task: () => Promise<T>): Promise<T> {
    return this.enqueue(task)
  }

  /**
   * True once enough discarded documents have piled up to be worth a vacuum
   */
  public needsVacuum(): boolean {
    return (
      this.minisearch.dirtCount >= VACUUM_MIN_DIRT_COUNT &&
      this.minisearch.dirtFactor >= VACUUM_MIN_DIRT_FACTOR
    )
  }

  /** The vacuum waiting in the queue, so repeated calls share one */
  private pendingVacuum: Promise<void> | null = null

  /**
   * Sweep out the entries left by discarded documents, once enough have piled up.
   * Queued behind any running add; never rejects.
   */
  public vacuumIfDirty(): Promise<void> {
    if (this.pendingVacuum) return this.pendingVacuum
    const run = this.enqueue(async () => {
      this.pendingVacuum = null
      if (!this.needsVacuum()) return
      const minisearch = this.minisearch
      // A vacuum left jammed by a failure would make vacuum() wait on it forever
      if (minisearch.isVacuuming) clearVacuumState(minisearch)
      try {
        await minisearch.vacuum(VACUUM_OPTIONS)
      } catch (e) {
        console.error(
          'Omnisearch - index vacuum failed, retrying after the next indexing',
          e
        )
        clearVacuumState(minisearch)
      }
    })
    this.pendingVacuum = run
    return run
  }

  /**
   * Add notes/PDFs/images to the search index
   * @param paths
   */
  public addFromPaths(paths: string[]): Promise<void> {
    if (!paths.length) return Promise.resolve()
    const run = this.enqueue(() => this.addFromPathsNow(paths))
    // A vacuum already queued sits before this add: queue a fresh one after it
    this.pendingVacuum = null
    void this.vacuumIfDirty()
    return run
  }

  private async addFromPathsNow(paths: string[]): Promise<void> {
    logVerbose('Adding files', paths)
    let documents = (
      await Promise.all(
        // MiniSearch throws on a repeated ID, which loses the whole batch
        [...new Set(paths)].map(
          async path => await this.plugin.documentsRepository.getDocument(path)
        )
      )
    ).filter(d => !!d?.path)
    logVerbose('Sorting documents to first index markdown')
    // Index markdown files first
    documents = sortBy(documents, d => (d.path.endsWith('.md') ? 0 : 1))

    // If a document is already added, discard it
    this.discardPaths(
      documents.filter(d => this.indexedDocuments.has(d.path)).map(d => d.path)
    )

    // Split the documents in smaller chunks to add them to minisearch
    const chunkedDocs = chunkArray(documents, 500)
    for (const docs of chunkedDocs) {
      logVerbose('Indexing into search engine', docs)
      // Update the list of indexed docs
      docs.forEach(doc => {
        this.indexedDocuments.set(doc.path, doc.mtime)
        this.unsavedPaths.add(doc.path)
      })

      // Discard files that may have been already added (though it shouldn't happen)
      const alreadyAdded = docs.filter(doc => this.minisearch.has(doc.path))
      this.discardPaths(alreadyAdded.map(o => o.path))

      // Add docs to minisearch
      await this.minisearch.addAllAsync(docs)

      // A file may have been deleted while we were reading/indexing it.
      // Its delete handler ran before the doc was in minisearch,
      // so it couldn't discard it.
      // Remove vanished files now to avoid keeping stale entries.
      const deleted = docs.filter(
        doc => !this.plugin.app.vault.getAbstractFileByPath(doc.path)
      )
      if (deleted.length) {
        this.discardPaths(deleted.map(doc => doc.path))
      }
    }
  }

  /**
   * Discard a document from minisearch, then vacuum once enough have piled up.
   * Discarding never changes the index tree, so it is safe beside a running vacuum
   * @param paths
   */
  public removeFromPaths(paths: string[]): void {
    this.discardPaths(paths)
    if (paths.length) void this.vacuumIfDirty()
  }

  private discardPaths(paths: string[]): void {
    paths.forEach(p => this.indexedDocuments.delete(p))
    // Make sure to not discard a file that we don't have
    const existing = [...new Set(paths)].filter(p => this.minisearch.has(p))
    existing.forEach(p => this.unsavedPaths.add(p))
    this.minisearch.discardAll(existing)
  }

  /**
   * Searches the index for the given query,
   * and returns an array of raw results
   */
  public async search(
    query: Query,
    options: { prefixLength: number; singleFilePath?: string }
  ): Promise<SearchResultWithPath[]> {
    const settings = this.plugin.settings
    if (query.isEmpty()) {
      // this.previousResults = []
      // this.previousQuery = null
      return []
    }

    logVerbose('=== New search ===')
    logVerbose('Starting search for', query)

    let fuzziness: number
    switch (settings.fuzziness) {
      case '0':
        fuzziness = 0
        break
      case '1':
        fuzziness = 0.1
        break
      default:
        fuzziness = 0.2
        break
    }

    const searchTokens = this.tokenizer.tokenizeForSearch(query.segmentsToStr())
    logVerbose(JSON.stringify(searchTokens, null, 1))
    let results: SearchResultWithPath[] = this.minisearch.search(searchTokens, {
      prefix: term => term.length >= options.prefixLength,
      // length <= 3: no fuzziness
      // length <= 5: fuzziness of 10%
      // length > 5: fuzziness of 20%
      fuzzy: term =>
        term.length <= 3 ? 0 : term.length <= 5 ? fuzziness / 2 : fuzziness,
      boost: {
        basename: settings.weightBasename,
        aliases: settings.weightBasename,
        displayTitle: settings.weightBasename,
        directory: settings.weightDirectory,
        headings1: settings.weightH1,
        headings2: settings.weightH2,
        headings3: settings.weightH3,
        unmarkedTags: settings.weightUnmarkedTags,
      },
      // The query is already tokenized, don't tokenize again
      tokenize: text => [text],
      boostDocument(_id, _term, storedFields) {
        if (
          !storedFields?.mtime ||
          settings.recencyBoost === RecencyCutoff.Disabled
        ) {
          return 1
        }
        const mtime = storedFields?.mtime as number
        const now = new Date().valueOf()
        const daysElapsed = (now - mtime) / (24 * 3600_000)

        // Documents boost
        const cutoff = {
          [RecencyCutoff.Day]: -3,
          [RecencyCutoff.Week]: -0.3,
          [RecencyCutoff.Month]: -0.1,
        } as const
        return (
          1 + Math.exp(cutoff[settings.recencyBoost] * (daysElapsed / 1000))
        )
      },
    })

    logVerbose(`Found ${results.length} results`, results)

    // Filter query results to only keep files that match query.query.ext (if any)
    if (query.query.ext?.length) {
      results = results.filter(r => {
        // ".can" should match ".canvas"
        const ext = '.' + getExtension(r.id)
        return query.query.ext?.some(e =>
          ext.startsWith(e.startsWith('.') ? e : '.' + e)
        )
      })
    }

    // Filter query results that match the path
    if (query.query.path) {
      results = results.filter(r => {
        const rPath = settings.ignoreDiacritics
          ? removeDiacritics(
              r.id,
              settings.ignoreArabicDiacritics
            ).toLowerCase()
          : r.id.toLowerCase()
        return query.query.path?.some(p => rPath.includes(p.toLowerCase()))
      })
    }
    if (query.query.exclude.path) {
      results = results.filter(r => {
        const rPath = settings.ignoreDiacritics
          ? removeDiacritics(
              r.id,
              settings.ignoreArabicDiacritics
            ).toLowerCase()
          : r.id.toLowerCase()
        return !query.query.exclude.path?.some(p =>
          rPath.includes(p.toLowerCase())
        )
      })
    }

    if (!results.length) {
      return []
    }

    if (options.singleFilePath) {
      return results.filter(r => r.id === options.singleFilePath)
    }

    logVerbose(
      'searching with downranked folders',
      settings.downrankedFoldersFilters
    )

    // Hide or downrank files that are in Obsidian's excluded list
    if (settings.hideExcluded) {
      // Filter the files out
      results = results.filter(
        result =>
          !(
            this.plugin.app.metadataCache.isUserIgnored &&
            this.plugin.app.metadataCache.isUserIgnored(result.id)
          )
      )
    } else {
      // Just downrank them
      results.forEach(result => {
        if (
          this.plugin.app.metadataCache.isUserIgnored &&
          this.plugin.app.metadataCache.isUserIgnored(result.id)
        ) {
          result.score /= 10
        }
      })
    }

    // Extract tags from the query
    const tags = query.getTags()

    for (const result of results) {
      const path = result.id
      if (settings.downrankedFoldersFilters.length > 0) {
        // downrank files that are in folders listed in the downrankedFoldersFilters
        let downrankingFolder = false
        settings.downrankedFoldersFilters.forEach(filter => {
          if (path.startsWith(filter)) {
            // we don't want the filter to match the folder sources, e.g.
            // it needs to match a whole folder name
            if (path === filter || path.startsWith(filter + '/')) {
              logVerbose('searching with downranked folders in path: ', path)
              downrankingFolder = true
            }
          }
        })
        if (downrankingFolder) {
          result.score /= 10
        }
        const pathParts = path.split('/')
        const pathPartsLength = pathParts.length
        for (let i = 0; i < pathPartsLength; i++) {
          const pathPart = pathParts[i]
          if (settings.downrankedFoldersFilters.includes(pathPart)) {
            result.score /= 10
            break
          }
        }
      }

      const metadata = this.plugin.app.metadataCache.getCache(path)
      if (metadata) {
        // Boost custom properties
        for (const { name, weight } of settings.weightCustomProperties) {
          const values = metadata?.frontmatter?.[name] as string[] | undefined
          if (values && result.terms.some(t => values.includes(t))) {
            logVerbose(`Boosting field "${name}" x${weight} for ${path}`)
            result.score *= weight
          }
        }
      }

      // Boost results whose title (basename or displayTitle) starts with the full query
      const queryStr = query.segmentsToStr().toLowerCase()
      if (queryStr) {
        let title = (path.split('/').pop() ?? '').replace(/\.[^.]+$/, '')
        if (metadata && settings.displayTitle) {
          if (settings.displayTitle === '#heading') {
            title =
              metadata?.headings?.find(h => h.level === 1)?.heading ?? title
          } else {
            title =
              (metadata?.frontmatter?.[settings.displayTitle] as
                string | undefined) ?? title
          }
        }
        if (title.toLowerCase().startsWith(queryStr)) {
          logVerbose(`Exact title prefix match: ${path}`)
          result.score *= 100
        }
      }

      // Put the results with tags on top
      for (const tag of tags) {
        if (((result.tags as string[]) ?? []).includes(tag)) {
          result.score *= 100
        }
      }
    }
    logVerbose('Sorting and limiting results')

    // Sort results and keep the 50 best
    results = results.sort((a, b) => b.score - a.score).slice(0, 50)

    logVerbose('Filtered results:', results)

    if (results.length) logVerbose('First result:', results[0])

    const documents = await Promise.all(
      results.map(async result => {
        const doc = await this.plugin.documentsRepository.getDocument(result.id)
        if (!doc) {
          console.warn(`Omnisearch - Note "${result.id}" not in the live cache`)
          countError(true)
        }
        return doc
      })
    )

    // If the search query contains quotes, filter out results that don't have the exact match
    const exactTerms = query.getExactTerms()
    if (exactTerms.length) {
      logVerbose('Filtering with quoted terms: ', exactTerms)
      results = results.filter(r => {
        const document = documents.find(d => d.path === r.id)
        const title = document?.path.toLowerCase() ?? ''
        const content = normalizeExactMatchContent(document?.content ?? '')
        return exactTerms.every(
          q =>
            content.includes(q) ||
            removeDiacritics(
              title,
              this.plugin.settings.ignoreArabicDiacritics
            ).includes(q)
        )
      })
    }

    // If the search query contains exclude terms, filter out results that have them
    const exclusions = query.query.exclude.text
    if (exclusions.length) {
      logVerbose('Filtering with exclusions')
      results = results.filter(r => {
        const content = (
          documents.find(d => d.path === r.id)?.content ?? ''
        ).toLowerCase()
        return exclusions.every(q => !content.includes(q))
      })
    }

    logVerbose('Deduping')
    // FIXME:
    // Dedupe results - clutch for https://github.com/scambier/obsidian-omnisearch/issues/129
    results = results.filter(
      (result, index, arr) => arr.findIndex(t => t.id === result.id) === index
    )

    // this.previousQuery = query
    // this.previousResults = results

    return results
  }

  /**
   * Searches the index, and returns an array of ResultNote objects.
   * If we have the singleFile option set,
   * the array contains a single result from that file
   * @param query
   * @param options
   * @returns
   */
  public async getSuggestions(
    query: Query,
    options?: Partial<{ singleFilePath?: string }>
  ): Promise<ResultNote[]> {
    // Clear highlight regex cache for fresh search
    this.plugin.textProcessor.clearHighlightCache()

    // Get the raw results
    let results: SearchResultWithPath[]
    if (this.plugin.settings.simpleSearch) {
      results = await this.search(query, {
        prefixLength: 3,
        singleFilePath: options?.singleFilePath,
      })
    } else {
      results = await this.search(query, {
        prefixLength: 1,
        singleFilePath: options?.singleFilePath,
      })
    }

    const documents = await Promise.all(
      results.map(
        async result =>
          await this.plugin.documentsRepository.getDocument(result.id)
      )
    )

    // Inject embeds for images, documents, and PDFs
    let total = documents.length
    for (let i = 0; i < total; i++) {
      const doc = documents[i]
      if (!doc) continue

      const embeds = this.plugin.embedsRepository
        .getEmbeds(doc.path)
        .slice(0, this.plugin.settings.maxEmbeds)

      // Inject embeds in the results
      for (const embed of embeds) {
        const newDoc = await this.plugin.documentsRepository.getDocument(embed)
        if (!newDoc?.path) continue
        total++
        documents.splice(i + 1, 0, newDoc)
        results.splice(i + 1, 0, {
          id: newDoc.path,
          score: 0,
          terms: [],
          queryTerms: [],
          match: {},
          isEmbed: true,
        })
        i++ // Increment i to skip the newly inserted document
      }
    }

    // Map the raw results to get usable suggestions
    const resultNotes = results.map((result, index) => {
      logVerbose('Locating matches for', result.id)
      let note = documents.find(d => d.path === result.id)
      if (!note) {
        // throw new Error(`Omnisearch - Note "${result.id}" not indexed`)
        console.warn(`Omnisearch - Note "${result.id}" not in the live cache`)
        note = {
          content: '',
          basename: result.id,
          path: result.id,
        } as IndexedDocument
      }

      // Clean search matches that match quoted expressions,
      // and inject those expressions instead
      const foundWords = [
        // Matching terms from the result,
        // do not necessarily match the query
        ...result.terms,

        // Quoted expressions
        ...query.getExactTerms(),

        // Tags, starting with #
        ...query.getTags(),
      ]
      logVerbose('Matching tokens:', foundWords)

      logVerbose('Getting matches locations...')
      // Only compute matches eagerly for first 10 visible results
      // Remaining results compute matches lazily in ResultItemVault on mount
      const matches =
        index < 10
          ? this.plugin.textProcessor.getMatches(
              note.content,
              foundWords,
              query
            )
          : []
      logVerbose(`Matches for note "${note.path}"`, matches)
      const resultNote: ResultNote = {
        score: result.score,
        foundWords,
        matches,
        isEmbed: result.isEmbed as boolean,
        ...note,
      }
      return resultNote
    })

    logVerbose('Suggestions:', resultNotes)

    return resultNotes
  }

  /**
   * For cache saving: the terms. To be used inside runExclusive()
   */
  public getIndexChunks(): AsyncGenerator<IndexChunk> {
    return writeIndexChunks(this.minisearch)
  }

  /**
   * For cache saving: the rest of the index. To be read after the chunks, so that a note
   * removed in the meantime is left out
   */
  public getIndexHeader(): string {
    return writeIndexHeader(this.minisearch)
  }

  /**
   * For cache saving
   */
  public getSerializedIndexedDocuments(): { path: string; mtime: number }[] {
    return Array.from(this.indexedDocuments).map(([path, mtime]) => ({
      path,
      mtime,
    }))
  }

  private getOptions(): Options<IndexedDocument> {
    return {
      tokenize: this.tokenizer.tokenizeForIndexing.bind(this.tokenizer),
      extractField: (doc, fieldName) => {
        if (fieldName === 'directory') {
          // return path without the filename
          const parts = doc.path.split('/')
          parts.pop()
          return parts.join('/')
        }
        // MiniSearch expects a string. Some fields (e.g. `tags`) are arrays at
        // runtime, and MiniSearch stores/consumes them as such.
        return doc[fieldName as keyof IndexedDocument] as string
      },
      processTerm: (term: string) =>
        (this.plugin.settings.ignoreDiacritics
          ? removeDiacritics(term, this.plugin.settings.ignoreArabicDiacritics)
          : term
        ).toLowerCase(),
      idField: 'path',
      // vacuumIfDirty() runs it instead, never beside an add (minisearch#316)
      autoVacuum: false,
      fields: [
        'basename',
        // Different from `path`, since `path` is the unique index and needs to include the filename
        'directory',
        'aliases',
        'content',
        'headings1',
        'headings2',
        'headings3',
        'unmarkedTags',
      ],
      storeFields: ['tags', 'mtime'],
      logger(_level, _message, code) {
        if (code === 'version_conflict') {
          new Notice(
            'Omnisearch - Your index cache may be incorrect or corrupted. If this message keeps appearing, go to Settings to clear the cache.',
            5000
          )
        }
      },
    }
  }
}
