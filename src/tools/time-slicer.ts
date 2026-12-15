/** Short enough to leave room for input and drawing in a 60 fps frame */
const SLICE_MS = 8

const channel = new MessageChannel()
const waiting: (() => void)[] = []
channel.port1.onmessage = () => waiting.shift()?.()

/**
 * Let the app draw and react to input, then carry on.
 *
 * Not setTimeout(0): browsers stretch repeated timers to 4 ms and more, which made
 * ~1,000 pauses take ~23 s on a large vault. A message has no such minimum.
 */
function yieldToApp(): Promise<void> {
  return new Promise(resolve => {
    waiting.push(resolve)
    channel.port2.postMessage(null)
  })
}

/**
 * Splits long work on the main thread into short slices, so the app never freezes:
 *
 *     const slicer = new TimeSlicer()
 *     for (const item of items) {
 *       work(item)
 *       if (slicer.expired) await slicer.pause()
 *     }
 */
export class TimeSlicer {
  private sliceEnd = performance.now() + SLICE_MS

  get expired(): boolean {
    return performance.now() >= this.sliceEnd
  }

  async pause(): Promise<void> {
    await yieldToApp()
    this.sliceEnd = performance.now() + SLICE_MS
  }
}
