import type OmnisearchPlugin from './main'
import { isCacheEnabled } from './settings/utils'

/** Re-indexing this many notes at the next start takes about a second */
const SAVE_AFTER_CHANGES = 300
/** With fewer changes, save this long after the last time */
const SAVE_AFTER_MS = 4 * 3600_000
const CHECK_EVERY_MS = 60_000
/** Without a key press, click or scroll for this long, nobody is using the app */
const IDLE_AFTER_MS = 60_000
const RETRY_AFTER_MS = 30 * 60_000

/**
 * Saves the search cache while Obsidian runs, not only at its start: every note changed
 * since the last save is read and indexed again at the next start, and an Obsidian that
 * stays open for days piles up thousands of them.
 *
 * It saves when enough has changed and nobody is using the app. The work is cut in short
 * slices, so someone who comes back halfway doesn't notice it.
 */
export class CacheSaver {
  private lastSave = 0
  private lastInput = 0
  private retryAt = 0
  private saving = false
  private started = false
  private readonly stopped = new AbortController()

  constructor(private plugin: OmnisearchPlugin) {}

  /**
   * To be called once the index is complete. Until then nothing is saved: the app can lose
   * focus while the cache still loads, and the few notes indexed by then would replace it
   * @param lastSave When the cache that was loaded had been saved
   */
  public start(lastSave: number): void {
    if (this.stopped.signal.aborted) return
    this.started = true
    this.lastSave = lastSave
    const noteInput = (): void => {
      this.lastInput = Date.now()
    }
    noteInput()
    for (const event of ['keydown', 'pointerdown', 'wheel'] as const) {
      this.plugin.registerDomEvent(document, event, noteInput, {
        capture: true,
        passive: true,
      })
    }
    this.plugin.registerInterval(
      window.setInterval(() => void this.saveIfDue(), CHECK_EVERY_MS)
    )
  }

  /**
   * Stop for the rest of the session, also the save that is running
   */
  public stop(): void {
    this.stopped.abort()
  }

  /**
   * Save the cache if enough has changed and nobody is using the app; never rejects
   */
  public async saveIfDue(): Promise<void> {
    if (!this.isDue() || !this.isUserAway()) return
    await this.save()
  }

  /**
   * Save the cache now; never rejects
   */
  public async save(): Promise<void> {
    if (!this.started || this.saving || this.stopped.signal.aborted) return
    if (!isCacheEnabled()) return
    this.saving = true
    try {
      const { notesIndexer, searchEngine, database } = this.plugin
      await notesIndexer.refreshIndex()
      // Sweep out the re-indexed notes' old entries first, or the cache keeps them
      await searchEngine.vacuumIfDirty()
      // Inside the queue, so no note is added halfway
      await searchEngine.runExclusive(async () => {
        const unsaved = [...searchEngine.unsavedPaths]
        searchEngine.unsavedPaths.clear()
        try {
          await database.writeSearchCache(this.stopped.signal)
        } catch (e) {
          unsaved.forEach(path => searchEngine.unsavedPaths.add(path))
          throw e
        }
      })
      if (this.stopped.signal.aborted) return
      await this.plugin.embedsRepository.writeToCache()
      this.lastSave = Date.now()
    } catch (e) {
      this.retryAt = Date.now() + RETRY_AFTER_MS
      if (!this.stopped.signal.aborted) {
        console.error('Omnisearch - The cache could not be saved', e)
      }
    } finally {
      this.saving = false
    }
  }

  private isDue(): boolean {
    if (Date.now() < this.retryAt) return false
    const changes =
      this.plugin.searchEngine.unsavedPaths.size +
      this.plugin.notesIndexer.flaggedCount
    return (
      changes >= SAVE_AFTER_CHANGES ||
      (changes > 0 && Date.now() - this.lastSave >= SAVE_AFTER_MS)
    )
  }

  private isUserAway(): boolean {
    return (
      !activeDocument.hasFocus() || Date.now() - this.lastInput >= IDLE_AFTER_MS
    )
  }
}
