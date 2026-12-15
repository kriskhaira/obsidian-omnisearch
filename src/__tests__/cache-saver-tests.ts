import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CacheSaver } from '../cache-saver'
import type OmnisearchPlugin from '../main'

const settings = vi.hoisted(() => ({ cacheEnabled: true }))
vi.mock('../settings/utils', () => ({
  isCacheEnabled: () => settings.cacheEnabled,
}))

const MINUTE = 60_000
const HOUR = 60 * MINUTE

function setup() {
  const unsavedPaths = new Set<string>()
  const flagged = new Set<string>()
  const log: string[] = []
  const listeners: (() => void)[] = []
  const writeSearchCache = vi.fn(async (_signal: AbortSignal) => {
    log.push('write')
  })
  const plugin = {
    registerDomEvent: (_: unknown, __: unknown, callback: () => void) =>
      listeners.push(callback),
    registerInterval: () => undefined,
    notesIndexer: {
      get flaggedCount() {
        return flagged.size
      },
      refreshIndex: async () => {
        log.push(`refresh ${flagged.size}`)
        flagged.forEach(path => unsavedPaths.add(path))
        flagged.clear()
      },
    },
    searchEngine: {
      unsavedPaths,
      vacuumIfDirty: async () => void log.push('vacuum'),
      runExclusive: async (task: () => Promise<void>) => {
        log.push('exclusive')
        await task()
      },
    },
    database: { writeSearchCache },
    embedsRepository: { writeToCache: async () => void log.push('embeds') },
  } as unknown as OmnisearchPlugin
  const saver = new CacheSaver(plugin)
  const change = (count: number, paths: Set<string> = unsavedPaths): void => {
    for (let i = 0; i < count; i++) paths.add(`note-${i}.md`)
  }
  const press = (): void => listeners.forEach(callback => callback())
  return { saver, unsavedPaths, flagged, change, press, log, writeSearchCache }
}

describe('CacheSaver', () => {
  let focused = false
  beforeEach(() => {
    vi.useFakeTimers()
    settings.cacheEnabled = true
    focused = false
    vi.stubGlobal('activeDocument', { hasFocus: () => focused })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('saves once enough notes have changed', async () => {
    const { saver, unsavedPaths, change, writeSearchCache } = setup()
    saver.start(Date.now())
    change(299)
    await saver.saveIfDue()
    expect(writeSearchCache).not.toHaveBeenCalled()

    change(300)
    await saver.saveIfDue()
    expect(writeSearchCache).toHaveBeenCalledOnce()
    expect(unsavedPaths.size).toBe(0)
    await saver.saveIfDue()
    expect(writeSearchCache).toHaveBeenCalledOnce()
  })

  it('saves a few changes when the last save is long ago', async () => {
    const { saver, change, writeSearchCache } = setup()
    saver.start(Date.now())
    vi.advanceTimersByTime(5 * HOUR)
    await saver.saveIfDue()
    expect(writeSearchCache).not.toHaveBeenCalled()

    change(1)
    await saver.saveIfDue()
    expect(writeSearchCache).toHaveBeenCalledOnce()
    change(1)
    vi.advanceTimersByTime(HOUR)
    await saver.saveIfDue()
    expect(writeSearchCache).toHaveBeenCalledOnce()
  })

  // The app can lose focus while the cache still loads. Saving then would replace the
  // cache of the whole vault with the one note that was edited meanwhile
  it('saves nothing before the index is complete', async () => {
    const { saver, change, writeSearchCache } = setup()
    change(300)
    await saver.saveIfDue()
    await saver.save()
    expect(writeSearchCache).not.toHaveBeenCalled()

    saver.start(Date.now())
    await saver.saveIfDue()
    expect(writeSearchCache).toHaveBeenCalledOnce()
  })

  it('checks every minute by itself', async () => {
    const { saver, change, writeSearchCache } = setup()
    saver.start(Date.now())
    change(300)
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(writeSearchCache).toHaveBeenCalledOnce()
  })

  it('waits while someone is using the app', async () => {
    const { saver, change, press, writeSearchCache } = setup()
    saver.start(Date.now())
    change(300)
    focused = true
    press()
    await saver.saveIfDue()
    vi.advanceTimersByTime(MINUTE - 1)
    await saver.saveIfDue()
    expect(writeSearchCache).not.toHaveBeenCalled()

    // Nothing touched for a minute, or another app in front
    await vi.advanceTimersByTimeAsync(1)
    await saver.saveIfDue()
    expect(writeSearchCache).toHaveBeenCalledOnce()
    change(300)
    press()
    focused = false
    await saver.saveIfDue()
    expect(writeSearchCache).toHaveBeenCalledTimes(2)
  })

  it('indexes the flagged notes first, and writes inside the queue', async () => {
    const { saver, flagged, change, log } = setup()
    saver.start(Date.now())
    change(300, flagged)
    await saver.saveIfDue()
    expect(log).toEqual([
      'refresh 300',
      'vacuum',
      'exclusive',
      'write',
      'embeds',
    ])
  })

  it('keeps the changes of a failed save, and retries later', async () => {
    const error = vi.spyOn(console, 'error').mockReturnValue()
    const { saver, unsavedPaths, change, writeSearchCache } = setup()
    saver.start(Date.now())
    change(300)
    writeSearchCache.mockRejectedValueOnce(new Error('disk full'))
    await saver.saveIfDue()
    expect(error).toHaveBeenCalledOnce()
    expect(unsavedPaths.size).toBe(300)

    vi.advanceTimersByTime(29 * MINUTE)
    await saver.saveIfDue()
    expect(writeSearchCache).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(MINUTE)
    await saver.saveIfDue()
    expect(writeSearchCache).toHaveBeenCalledTimes(2)
    expect(unsavedPaths.size).toBe(0)
  })

  it('runs one save at a time', async () => {
    const { saver, change, writeSearchCache } = setup()
    saver.start(Date.now())
    change(300)
    await Promise.all([saver.save(), saver.save(), saver.saveIfDue()])
    expect(writeSearchCache).toHaveBeenCalledOnce()
  })

  it('stops for good, with the save that is running', async () => {
    const { saver, change, writeSearchCache } = setup()
    saver.start(Date.now())
    change(300)
    writeSearchCache.mockImplementationOnce(async signal => {
      saver.stop()
      expect(signal.aborted).toBe(true)
      throw new Error('stopped')
    })
    await saver.save()
    vi.advanceTimersByTime(5 * HOUR)
    await saver.saveIfDue()
    await saver.save()
    expect(writeSearchCache).toHaveBeenCalledOnce()
  })

  it('does nothing when the cache is switched off', async () => {
    const { saver, change, log } = setup()
    settings.cacheEnabled = false
    saver.start(Date.now())
    change(300)
    await saver.save()
    expect(log).toEqual([])
  })
})
