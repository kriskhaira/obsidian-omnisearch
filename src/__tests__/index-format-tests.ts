import MiniSearch from 'minisearch'
import { describe, expect, it, vi } from 'vitest'
import {
  readIndex,
  writeIndexChunks,
  writeIndexHeader,
  type IndexChunk,
} from '../search/index-format'
import { TimeSlicer } from '../tools/time-slicer'

const options = {
  idField: 'path',
  fields: ['title', 'content'],
  storeFields: ['mtime'],
  autoVacuum: false,
}

// Deterministic words, so a failure reproduces exactly
function makeWords(count: number, seed: number): string {
  let state = seed
  const words: string[] = []
  for (let i = 0; i < count; i++) {
    let word = ''
    do {
      state = (state * 1103515245 + 12345) % 2147483648
      word += ['a', 'b', 'c', 'd', 'é', '夏', '🌿'][
        Math.floor((state / 2147483648) * 7)
      ]
    } while (state % 5)
    words.push(word)
  }
  return words.join(' ')
}

function makeIndex(notes: number, wordsPerNote = 60): MiniSearch {
  const minisearch = new MiniSearch(options)
  minisearch.addAll(
    Array.from({ length: notes }, (_, i) => ({
      path: `note-${i}.md`,
      title: `note ${i}`,
      content: makeWords(wordsPerNote, i),
      mtime: i,
    }))
  )
  return minisearch
}

async function writeAll(minisearch: MiniSearch): Promise<IndexChunk[]> {
  const chunks: IndexChunk[] = []
  for await (const chunk of writeIndexChunks(minisearch)) chunks.push(chunk)
  return chunks
}

async function saveAndLoad(minisearch: MiniSearch): Promise<MiniSearch> {
  const chunks = await writeAll(minisearch)
  return readIndex(writeIndexHeader(minisearch), chunks, options)
}

const tree = (minisearch: MiniSearch): unknown =>
  (minisearch as unknown as { _index: { _tree: unknown } })._index._tree

describe('index format', () => {
  it('loads the same index that was saved', async () => {
    const minisearch = makeIndex(200)
    const loaded = await saveAndLoad(minisearch)

    expect(tree(loaded)).toEqual(tree(minisearch))
    expect(loaded.toJSON()).toEqual(minisearch.toJSON())
    const query = ['abc', { prefix: true, fuzzy: 0.4 }] as const
    expect(minisearch.search(...query).length).toBeGreaterThan(0)
    expect(loaded.search(...query)).toEqual(minisearch.search(...query))
  })

  it('splits a large index into chunks', async () => {
    const minisearch = makeIndex(2500, 120)
    const chunks = await writeAll(minisearch)
    expect(chunks.length).toBeGreaterThan(1)

    const loaded = await readIndex(
      writeIndexHeader(minisearch),
      chunks,
      options
    )
    expect(loaded.toJSON()).toEqual(minisearch.toJSON())
    // Freed while loading, so the saved copy doesn't double the memory
    expect(chunks).toEqual([])
  })

  it('loads an empty index', async () => {
    const loaded = await saveAndLoad(new MiniSearch(options))
    expect(loaded.documentCount).toBe(0)
    loaded.add({ path: 'a.md', title: 'rattan', content: '', mtime: 1 })
    expect(loaded.search('rattan')).toHaveLength(1)
  })

  it('loads an index that can still be edited and vacuumed', async () => {
    const minisearch = makeIndex(100)
    minisearch.discard('note-3.md')
    const loaded = await saveAndLoad(minisearch)
    expect(loaded.dirtCount).toBe(1)

    for (const index of [loaded, minisearch]) {
      index.discard('note-4.md')
      index.add({ path: 'note-4.md', title: 'rattan', content: '', mtime: 5 })
      await index.vacuum()
    }
    expect(tree(loaded)).toEqual(tree(minisearch))
    expect(loaded.toJSON()).toEqual(minisearch.toJSON())
  })

  it('pauses between short slices of work', async () => {
    const minisearch = makeIndex(500)
    // Every look at the clock costs 5 ms, so a pause is due at every second look
    let now = 0
    const clock = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => (now += 5))
    const pause = vi.spyOn(TimeSlicer.prototype, 'pause')
    try {
      const chunks = await writeAll(minisearch)
      expect(pause.mock.calls.length).toBeGreaterThan(10)
      pause.mockClear()
      await readIndex(writeIndexHeader(minisearch), chunks, options)
      expect(pause.mock.calls.length).toBeGreaterThan(10)
    } finally {
      clock.mockRestore()
    }
  })
})
