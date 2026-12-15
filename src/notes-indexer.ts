import type { TAbstractFile } from 'obsidian'
import type OmnisearchPlugin from './main'
import { removeAnchors } from './tools/notes'
import type { IndexedDocument } from './globals'
import {
  getExtension,
  isFileCanvas,
  isFileBase,
  isFileFromDataloom,
  isFileImage,
  isFileOffice,
  isFilePDF,
  logVerbose,
} from './tools/utils'

export class NotesIndexer {
  /**
   * Paths, not files: Obsidian makes a new TFile when a note is deleted and created
   * again, so a Set of files can hold one path twice. Indexing it twice throws, and
   * every other note in the queue is left out of the search results.
   */
  private notesToReindex = new Set<string>()

  constructor(private plugin: OmnisearchPlugin) {}

  /**
   * Updated notes are not reindexed immediately for performance reasons.
   * They're added to a list, and reindex is done the next time we open Omnisearch.
   */
  public flagNoteForReindex(note: TAbstractFile): void {
    this.notesToReindex.add(note.path)
  }

  /** Number of changed notes that wait for the next refresh */
  public get flaggedCount(): number {
    return this.notesToReindex.size
  }

  public async refreshIndex(): Promise<void> {
    // Take the queue now: an edit flagged while this refresh waits behind the index
    // queue stays queued for the next refresh, instead of being cleared unindexed
    const queued = [...this.notesToReindex]
    this.notesToReindex.clear()

    // A note can be deleted after being flagged for reindexing. Skip those,
    // and make sure their stale path is removed from the search index.
    const existingPaths = queued.filter(path =>
      this.plugin.app.vault.getAbstractFileByPath(path)
    )
    for (const path of existingPaths) {
      logVerbose('Updating file', path)
      await this.plugin.documentsRepository.addDocument(path)
    }

    // addFromPaths discards each note's old entry itself, just before adding the
    // new one, so the note stays searchable while it waits behind a vacuum
    if (existingPaths.length) {
      await this.plugin.searchEngine.addFromPaths(existingPaths)
    }

    const deletedPaths = queued.filter(path => !existingPaths.includes(path))
    if (deletedPaths.length) {
      this.plugin.searchEngine.removeFromPaths(deletedPaths)
    }
  }

  public isFileIndexable(path: string): boolean {
    // Skip excluded files when hideExcluded is enabled
    if (
      this.plugin.settings.hideExcluded &&
      this.plugin.app.metadataCache.isUserIgnored &&
      this.plugin.app.metadataCache.isUserIgnored(path)
    ) {
      return false
    }

    return this.isFilenameIndexable(path) || this.isContentIndexable(path)
  }

  public isContentIndexable(path: string): boolean {
    const settings = this.plugin.settings
    const hasTextExtractor = !!this.plugin.getTextExtractor()
    const hasAIImageAnalyzer = !!this.plugin.getAIImageAnalyzer()
    const canIndexPDF = hasTextExtractor && settings.PDFIndexing
    const canIndexImages = hasTextExtractor && settings.imagesIndexing
    const canIndexOfficeDocuments = hasTextExtractor && settings.officeIndexing
    const canIndexImagesAI = hasAIImageAnalyzer && settings.aiImageIndexing
    return (
      this.isFilePlaintext(path) ||
      isFileCanvas(path) ||
      isFileFromDataloom(path) ||
      (canIndexPDF && isFilePDF(path)) ||
      (canIndexImages && isFileImage(path)) ||
      (canIndexOfficeDocuments && isFileOffice(path)) ||
      (canIndexImagesAI && isFileImage(path))
    )
  }

  public isFilenameIndexable(path: string): boolean {
    return (
      this.canIndexUnsupportedFiles() ||
      this.isFilePlaintext(path) ||
      isFileCanvas(path) ||
      isFileBase(path) ||
      isFileFromDataloom(path)
    )
  }

  public canIndexUnsupportedFiles(): boolean {
    return (
      this.plugin.settings.unsupportedFilesIndexing === 'yes' ||
      (this.plugin.settings.unsupportedFilesIndexing === 'default' &&
        !!this.plugin.app.vault.getConfig('showUnsupportedFiles'))
    )
  }

  /**
   * Index a non-existing note.
   * Useful to find internal links that lead (yet) to nowhere
   * @param name
   * @param parent The note referencing the
   */
  public generateIndexableNonexistingDocument(
    name: string,
    parent: string
  ): IndexedDocument {
    name = removeAnchors(name)
    const filename = name + (name.endsWith('.md') ? '' : '.md')

    return {
      path: filename,
      basename: name,
      displayTitle: '',
      mtime: 0,

      content: '',
      tags: [],
      unmarkedTags: [],
      aliases: '',
      headings1: '',
      headings2: '',
      headings3: '',

      doesNotExist: true,
      parent,
    }
  }

  public isFilePlaintext(path: string): boolean {
    return (
      [...this.plugin.settings.indexedFileTypes, 'md'].some(
        t => getExtension(path) === t.toLowerCase()
      ) ||
      (this.plugin.settings.indexFilesWithoutExtension && !path.includes('.'))
    )
  }
}
