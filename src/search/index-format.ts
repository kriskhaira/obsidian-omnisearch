import MiniSearch, { type Options } from 'minisearch'
import { TimeSlicer } from '../tools/time-slicer'

/**
 * How the search index is saved: many small chunks that are written and read in short
 * time slices. As one JSON string, a 1.2M-term index (160 MB) blocked Obsidian for
 * ~9 s at every start and ~5 s at every save.
 *
 * MiniSearch keeps its terms in a tree of Maps: the path to a node spells the term, and
 * the key '' holds the term's data (field id -> document id -> count). The chunks list
 * the terms in tree order, each with only the path steps that the previous term didn't
 * have. Reading them back rebuilds the same tree directly, without the search for the
 * right branch that makes adding a term slow.
 */
export type IndexChunk = {
  /** JSON string[]: the path steps of this chunk's terms */
  steps: string
  /**
   * For each term: path steps shared with the previous term, new path steps, fields,
   * then for each field: field id, documents, then for each document: id, count
   */
  numbers: Uint32Array
}

type TermData = Map<number, Map<number, number>>
type TreeNode = Map<string, TreeNode | TermData>

const TERM_DATA = ''
const CHUNK_NUMBERS = 400_000
/** Numbers handled between two looks at the clock: well under a millisecond */
const CLOCK_EVERY = 1024

function getTree(minisearch: MiniSearch): TreeNode {
  return (minisearch as unknown as { _index: { _tree: TreeNode } })._index._tree
}

/**
 * Nothing may add to or vacuum the index before the last chunk is out
 */
export async function* writeIndexChunks(
  minisearch: MiniSearch
): AsyncGenerator<IndexChunk> {
  const slicer = new TimeSlicer()
  let steps: string[] = []
  let numbers: number[] = []
  let nextClock = CLOCK_EVERY

  const path: string[] = []
  /** How many steps of the path the reader already has */
  let shared = 0
  const nodes = [getTree(minisearch).entries()]
  while (nodes.length) {
    const next = nodes[nodes.length - 1].next()
    if (next.done) {
      nodes.pop()
      path.pop()
      shared = Math.min(shared, path.length)
      continue
    }
    const [key, value] = next.value
    if (key !== TERM_DATA) {
      path.push(key)
      nodes.push((value as TreeNode).entries())
      continue
    }

    const fields = value as TermData
    numbers.push(shared, path.length - shared, fields.size)
    for (; shared < path.length; shared++) steps.push(path[shared])
    for (const [fieldId, counts] of fields) {
      numbers.push(fieldId, counts.size)
      for (const [documentId, count] of counts) numbers.push(documentId, count)
    }

    if (numbers.length >= CHUNK_NUMBERS) {
      yield { steps: JSON.stringify(steps), numbers: Uint32Array.from(numbers) }
      steps = []
      numbers = []
      nextClock = CLOCK_EVERY
    }
    if (numbers.length >= nextClock) {
      nextClock = numbers.length + CLOCK_EVERY
      if (slicer.expired) await slicer.pause()
    }
  }
  if (numbers.length) {
    yield { steps: JSON.stringify(steps), numbers: Uint32Array.from(numbers) }
  }
}

/**
 * Everything but the terms: the documents, the fields and the counters
 */
export function writeIndexHeader(minisearch: MiniSearch): string {
  const withoutTerms = Object.create(minisearch, {
    _index: { value: [] },
  }) as MiniSearch
  return JSON.stringify(withoutTerms.toJSON())
}

/**
 * Takes the chunks out of the array as it goes, to free their memory early
 */
export async function readIndex<T>(
  header: string,
  chunks: IndexChunk[],
  options: Options<T>
): Promise<MiniSearch<T>> {
  const slicer = new TimeSlicer()
  const minisearch = MiniSearch.loadJSON<T>(header, options)
  const nodes = [getTree(minisearch)]
  for (let chunk = chunks.shift(); chunk; chunk = chunks.shift()) {
    const steps = JSON.parse(chunk.steps) as string[]
    const { numbers } = chunk
    let step = 0
    let i = 0
    let nextClock = 0
    while (i < numbers.length) {
      if (i >= nextClock) {
        nextClock = i + CLOCK_EVERY
        if (slicer.expired) await slicer.pause()
      }
      nodes.length = numbers[i++] + 1
      for (let left = numbers[i++]; left > 0; left--) {
        const node: TreeNode = new Map()
        nodes[nodes.length - 1].set(steps[step++], node)
        nodes.push(node)
      }
      const fields: TermData = new Map()
      for (let left = numbers[i++]; left > 0; left--) {
        const fieldId = numbers[i++]
        const counts = new Map<number, number>()
        for (let docs = numbers[i++]; docs > 0; docs--) {
          counts.set(numbers[i++], numbers[i++])
        }
        fields.set(fieldId, counts)
      }
      nodes[nodes.length - 1].set(TERM_DATA, fields)
    }
  }
  return minisearch
}
