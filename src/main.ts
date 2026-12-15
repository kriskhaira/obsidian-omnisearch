import {
  App,
  Notice,
  Platform,
  Plugin,
  type PluginManifest,
  TFile,
} from 'obsidian'
import {
  OmnisearchInFileModal,
  OmnisearchVaultModal,
} from './components/modals'
import {
  getDefaultSettings,
  loadSettings,
  SettingsTab,
  showExcerpt,
} from './settings'
import type { OmnisearchSettings } from './settings/utils'
import { isCacheEnabled } from './settings/utils'
import { isPluginDisabled } from './settings/utils'
import {
  eventBus,
  EventNames,
  getCommunityPlugin,
  indexingStep,
  IndexingStepType,
  type DocumentRef,
  type AIImageAnalyzerAPI,
  type ChsSegmenter,
  type TextExtractorApi,
} from './globals'
import { notifyOnIndexed, registerAPI } from './tools/api'
import { Database } from './database'
import { SearchEngine } from './search/search-engine'
import { DocumentsRepository } from './repositories/documents-repository'
import { logVerbose } from './tools/utils'
import { NotesIndexer } from './notes-indexer'
import { TextProcessor } from './tools/text-processing'
import { EmbedsRepository } from './repositories/embeds-repository'
import { SearchHistory } from './search/search-history'
import { CacheSaver } from './cache-saver'
import { TimeSlicer } from './tools/time-slicer'
import type { OmnisearchServer } from './tools/api-server'

export default class OmnisearchPlugin extends Plugin {
  public apiHttpServer: null | OmnisearchServer = null
  public settings: OmnisearchSettings = getDefaultSettings(this.app)

  public readonly documentsRepository: DocumentsRepository
  public readonly embedsRepository = new EmbedsRepository(this)
  public readonly database = new Database(this)
  public readonly cacheSaver = new CacheSaver(this)

  public readonly notesIndexer = new NotesIndexer(this)
  public readonly textProcessor = new TextProcessor(this)
  public readonly searchEngine = new SearchEngine(this)
  public readonly searchHistory = new SearchHistory(this)

  private ribbonButton?: HTMLElement
  private refreshIndexCallback?: (ev: FocusEvent) => void

  constructor(app: App, manifest: PluginManifest) {
    super(app, manifest)
    this.documentsRepository = new DocumentsRepository(this)
  }

  async onload(): Promise<void> {
    this.settings = await loadSettings(this)
    this.addSettingTab(new SettingsTab(this))

    if (Platform.isDesktop) {
      import('./tools/api-server')
        .then(m => (this.apiHttpServer = m.getServer(this)))
        .catch(e => {
          console.error('Omnisearch - Failed to load API server', e)
        })
    }

    if (isPluginDisabled(this.app)) {
      console.debug('Plugin disabled')
      return
    }

    await cleanOldCacheFiles(this.app)
    await this.database.clearOldDatabases()
    // Say so already: the search can be opened before the layout is ready
    indexingStep.set(IndexingStepType.LoadingCache)
    if (isCacheEnabled()) {
      this.searchEngine.startPreload()
    }

    registerAPI(this)

    const settings = this.settings
    if (settings.ribbonIcon) {
      this.addRibbonButton()
    }

    eventBus.disable('vault')
    eventBus.disable('infile')
    eventBus.on('global', EventNames.ToggleExcerpts, () => {
      showExcerpt.set(!settings.showExcerpt)
    })

    // Commands to display Omnisearch modals
    this.addCommand({
      id: 'show-modal',
      name: 'Vault search',
      callback: () => {
        new OmnisearchVaultModal(this).open()
      },
    })

    this.addCommand({
      id: 'show-modal-infile',
      name: 'In-file search',
      editorCallback: (_editor, view) => {
        if (view.file) {
          new OmnisearchInFileModal(this, view.file).open()
        }
      },
    })

    const searchEngine = this.searchEngine

    this.app.workspace.onLayoutReady(async () => {
      // Listeners to keep the search index up-to-date
      this.registerEvent(
        this.app.vault.on('create', async file => {
          if (!(file instanceof TFile)) return
          if (this.notesIndexer.isFileIndexable(file.path)) {
            logVerbose('Indexing new file', file.path)
            try {
              await searchEngine.addFromPaths([file.path])
            } catch (e) {
              console.error('Omnisearch - Error indexing new file', e)
            }
            this.embedsRepository.refreshEmbedsForNote(file.path)
          }
        })
      )
      this.registerEvent(
        this.app.vault.on('delete', file => {
          if (!(file instanceof TFile)) return
          logVerbose('Removing file', file.path)
          this.documentsRepository.removeDocument(file.path)
          searchEngine.removeFromPaths([file.path])
          this.embedsRepository.removeFile(file.path)
        })
      )
      this.registerEvent(
        this.app.vault.on('modify', async file => {
          if (!(file instanceof TFile)) return
          if (this.notesIndexer.isFileIndexable(file.path)) {
            this.notesIndexer.flagNoteForReindex(file)
          }
          this.embedsRepository.refreshEmbedsForNote(file.path)
        })
      )
      this.registerEvent(
        this.app.vault.on('rename', async (file, oldPath) => {
          if (!(file instanceof TFile)) return
          if (this.notesIndexer.isFileIndexable(file.path)) {
            logVerbose('Renaming file', file.path)
            this.documentsRepository.removeDocument(oldPath)
            await this.documentsRepository.addDocument(file.path)

            searchEngine.removeFromPaths([oldPath])
            await searchEngine.addFromPaths([file.path])

            this.embedsRepository.renameFile(oldPath, file.path)
          }
        })
      )

      this.refreshIndexCallback = () => {
        this.notesIndexer
          .refreshIndex()
          .then(() => this.cacheSaver.saveIfDue())
          .catch(e => console.error(e))
      }
      addEventListener('blur', this.refreshIndexCallback)

      await this.executeFirstLaunchTasks()
      await this.populateIndex()

      if (this.apiHttpServer && settings.httpApiEnabled) {
        this.apiHttpServer.listen(settings.httpApiPort)
      }
    })
  }

  async executeFirstLaunchTasks(): Promise<void> {
    const code = '1.21.0'
    // if (settings.welcomeMessage !== code && getTextExtractor()) {
    //   const welcome = new DocumentFragment()
    //   welcome.createSpan({}, span => {
    //     span.innerHTML = `🔎 Omnisearch can now index .docx and .xlsx documents. Don't forget to update Text Extractor and enable the toggle in Omnisearch settings.`
    //   })
    //   new Notice(welcome, 20_000)
    // }
    // Saving settings on every start held up the index load by up to 3 s at startup
    if (this.settings.welcomeMessage === code) return
    this.settings.welcomeMessage = code
    await this.saveData(this.settings)
  }

  onunload(): void {
    // @ts-expect-error - the global API is defined at runtime in tools/api.ts
    delete window['omnisearch']

    if (this.refreshIndexCallback) {
      removeEventListener('blur', this.refreshIndexCallback)
    }

    // The cache is kept on unload: a plugin reload (every update) used to wipe it, and the
    // next start re-indexed the whole vault. Settings → Clear cache still removes it
    this.cacheSaver.stop()
    this.apiHttpServer?.close()
  }

  addRibbonButton(): void {
    this.ribbonButton = this.addRibbonIcon('search', 'Omnisearch', _evt => {
      new OmnisearchVaultModal(this).open()
    })
  }

  removeRibbonButton(): void {
    if (this.ribbonButton) {
      this.ribbonButton.parentNode?.removeChild(this.ribbonButton)
    }
  }

  /**
   * Plugin dependency - Chs Patch for Chinese word segmentation
   * @returns
   */
  public getChsSegmenter(): ChsSegmenter | undefined {
    return getCommunityPlugin<ChsSegmenter>(this.app, 'cm-chs-patch')
  }

  /**
   * Plugin dependency - Text Extractor
   * @returns
   */
  public getTextExtractor(): TextExtractorApi | undefined {
    return getCommunityPlugin<{ api?: TextExtractorApi }>(
      this.app,
      'text-extractor'
    )?.api
  }

  /**
   * Plugin dependency - Ai Image Analyzer
   * @returns
   */
  public getAIImageAnalyzer(): AIImageAnalyzerAPI | undefined {
    return getCommunityPlugin<{ api?: AIImageAnalyzerAPI }>(
      this.app,
      'ai-image-analyzer'
    )?.api
  }

  private async populateIndex(): Promise<void> {
    console.debug(`Cache is ${isCacheEnabled() ? 'enabled' : 'disabled'}`)
    const searchEngine = this.searchEngine
    indexingStep.set(IndexingStepType.LoadingCache)
    const cache = isCacheEnabled() ? await searchEngine.loadCache() : null
    // A cache that is missing, in an old format or full of dead entries is saved at once
    const saveNow = !cache || cache.outdated || searchEngine.needsVacuum()

    // Listed after the cache is loaded, to include what changed in the meantime
    indexingStep.set(IndexingStepType.ReadingFiles)
    const files: DocumentRef[] = []
    const slicer = new TimeSlicer()
    for (const file of this.app.vault.getFiles()) {
      if (slicer.expired) await slicer.pause()
      if (this.notesIndexer.isFileIndexable(file.path)) {
        files.push({ path: file.path, mtime: file.stat.mtime })
      }
    }
    console.debug(`${files.length} files total`)
    const diff = searchEngine.getDocumentsToReindex(files)

    if (isCacheEnabled()) {
      if (diff.toAdd.length) {
        console.debug(
          'Total number of files to add/update: ' + diff.toAdd.length
        )
      }
      if (diff.toRemove.length) {
        console.debug(
          'Total number of files to remove: ' + diff.toRemove.length
        )
      }
    }

    if (diff.toAdd.length >= 1000 && isCacheEnabled()) {
      new Notice(
        `${diff.toAdd.length} files need to be indexed. Obsidian may experience stutters and freezes during the process`,
        10_000
      )
    }

    indexingStep.set(IndexingStepType.IndexingFiles)
    searchEngine.removeFromPaths(diff.toRemove.map(o => o.path))
    await searchEngine.addFromPaths(diff.toAdd.map(o => o.path))

    if (diff.toAdd.length >= 1000 && isCacheEnabled()) {
      new Notice(`Your files have been indexed.`)
    }
    indexingStep.set(IndexingStepType.Done)
    notifyOnIndexed()

    this.cacheSaver.start(cache?.savedAt ?? 0)
    if (saveNow) await this.cacheSaver.save()
  }
}

/**
 * Read the files and feed them to Minisearch
 */

async function cleanOldCacheFiles(app: App) {
  const toDelete = [
    `${app.vault.configDir}/plugins/omnisearch/searchIndex.json`,
    `${app.vault.configDir}/plugins/omnisearch/notesCache.json`,
    `${app.vault.configDir}/plugins/omnisearch/notesCache.data`,
    `${app.vault.configDir}/plugins/omnisearch/searchIndex.data`,
    `${app.vault.configDir}/plugins/omnisearch/historyCache.json`,
    `${app.vault.configDir}/plugins/omnisearch/pdfCache.data`,
  ]
  for (const item of toDelete) {
    if (await app.vault.adapter.exists(item)) {
      try {
        await app.vault.adapter.remove(item)
      } catch {
        // The file is already gone; nothing to do.
      }
    }
  }
}
