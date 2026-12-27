/**
 * BroadcastChannel between the several tabs one test document stands for.
 * Messages arrive in a later task, as in a browser. `cut`: a tab that crashed
 * or was suspended; it gets what it missed when it is restored.
 */
export class FakeBroadcastChannel {
  static all = new Set<FakeBroadcastChannel>()
  /** Everything ever posted, for what must not be in it. */
  static posted: unknown[] = []
  static reset() { FakeBroadcastChannel.all.clear(); FakeBroadcastChannel.posted = [] }
  onmessage: ((event: { data: unknown }) => void) | null = null
  cut = false
  private held: unknown[] = []
  constructor(public name: string) { FakeBroadcastChannel.all.add(this) }
  postMessage(message: unknown) {
    if (this.cut) return
    const data = structuredClone(message)
    FakeBroadcastChannel.posted.push(data)
    const others = [...FakeBroadcastChannel.all].filter(other => other !== this && other.name === this.name)
    setTimeout(() => {
      for (const other of others) if (FakeBroadcastChannel.all.has(other)) { if (other.cut) other.held.push(data); else other.onmessage?.({ data }) }
    }, 1)
  }
  restore() { this.cut = false; for (const data of this.held.splice(0)) this.onmessage?.({ data }) }
  close() { FakeBroadcastChannel.all.delete(this) }
}
