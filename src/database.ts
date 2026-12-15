import Dexie from 'dexie'
import type { AsPlainObject } from 'minisearch'
import type { DocumentRef } from './globals'
import { Notice } from 'obsidian'
import type OmnisearchPlugin from './main'
import type { IndexChunk } from './search/index-format'

export type SearchCache = {
  date: string
  paths: DocumentRef[]
  data: AsPlainObject | string
  /** null: an older cache, with the whole index in `data` */
  chunks: IndexChunk[] | null
}

export class Database extends Dexie {
  public static readonly dbVersion = 11
  /** Dexie upgrades it in place: it only lacks the indexChunks table */
  private static readonly upgradableVersion = 10
  searchHistory!: Dexie.Table<{ id?: number; query: string }, number>
  minisearch!: Dexie.Table<
    {
      date: string
      paths: DocumentRef[]
      /** The index without its terms if there are chunks, or else all of it */
      data: AsPlainObject | string
      /** Keys of the index chunks, in order */
      chunks?: number[]
    },
    string
  >
  indexChunks!: Dexie.Table<IndexChunk & { id?: number }, number>
  embeds!: Dexie.Table<{ embedded: string; referencedBy: string[] }, string>

  constructor(private plugin: OmnisearchPlugin) {
    super(Database.getDbName(plugin.app.appId))
    // Database structure
    this.version(Database.dbVersion).stores({
      searchHistory: '++id',
      minisearch: 'date',
      indexChunks: '++id',
      embeds: 'embedded',
    })
  }

  private static getDbName(appId: string) {
    return 'omnisearch/cache/' + appId
  }

  //#endregion Table declarations

  public async readSearchCache(): Promise<SearchCache | null> {
    try {
      // One transaction, so no save can replace the chunks halfway
      return await this.transaction(
        'r',
        this.minisearch,
        this.indexChunks,
        async () => {
          const cache = await this.minisearch.toCollection().first()
          if (!cache) return null
          if (!cache.chunks) return { ...cache, chunks: null }
          const chunks = await this.indexChunks.bulkGet(cache.chunks)
          if (chunks.includes(undefined)) throw new Error('Missing index chunk')
          return { ...cache, chunks: chunks as IndexChunk[] }
        }
      )
    } catch (e) {
      new Notice(
        'Omnisearch - Cache missing or invalid. Some freezes may occur while Omnisearch indexes your vault.'
      )
      console.error('Omnisearch - Error while loading Minisearch cache')
      console.error(e)
      return null
    }
  }

  /**
   * Saves the index in small steps. The new chunks are added next to the old cache,
   * and one last transaction swaps the two: a quit or crash halfway keeps the old cache.
   * Nothing may be added to the index meanwhile; a note removed meanwhile is fine.
   */
  public async writeSearchCache(signal: AbortSignal): Promise<void> {
    const { searchEngine } = this.plugin
    const chunks: number[] = []
    try {
      for await (const chunk of searchEngine.getIndexChunks()) {
        chunks.push(await this.indexChunks.add(chunk))
        if (signal.aborted) throw new Error('Cache saving was stopped')
      }
      const data = searchEngine.getIndexHeader()
      const paths = searchEngine.getSerializedIndexedDocuments()
      const date = new Date().toISOString()
      await this.transaction(
        'rw',
        this.minisearch,
        this.indexChunks,
        async () => {
          // deleteCache() may have run while this transaction waited for its turn
          if (signal.aborted) throw new Error('Cache saving was stopped')
          await this.minisearch.clear()
          await this.minisearch.add({ date, paths, data, chunks })
          await this.indexChunks.where('id').noneOf(chunks).delete()
        }
      )
    } catch (e) {
      await this.indexChunks.bulkDelete(chunks).catch(() => undefined)
      throw e
    }
    console.debug('Omnisearch - Search cache written')
  }

  /**
   * Deletes Omnisearch databases that have an older version than the current one
   */
  public async clearOldDatabases(): Promise<void> {
    const toDelete = (await indexedDB.databases()).filter(
      db =>
        db.name === Database.getDbName(this.plugin.app.appId) &&
        // version multiplied by 10 https://github.com/dexie/Dexie.js/issues/59
        db.version !== Database.dbVersion * 10 &&
        db.version !== Database.upgradableVersion * 10
    )
    if (toDelete.length) {
      console.debug('Omnisearch - Those IndexedDb databases will be deleted:')
      for (const db of toDelete) {
        if (db.name) {
          indexedDB.deleteDatabase(db.name)
        }
      }
    }
  }

  public async deleteCache(): Promise<void> {
    const tables = [this.minisearch, this.indexChunks, this.embeds]
    await this.transaction('rw', tables, () =>
      Promise.all(tables.map(table => table.clear()))
    )
  }

  /**
   * Also stops saving until the restart: the index in memory was made with the settings
   * from before, and saving it again would bring them back
   */
  public async clearCache() {
    this.plugin.cacheSaver.stop()
    await this.deleteCache()
    new Notice('Omnisearch - Cache cleared. Please restart Obsidian.')
  }
}
