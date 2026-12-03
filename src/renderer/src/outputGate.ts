import type { TerminalOutput, TerminalSnapshot } from './desk'

/** Subscribe first, then load a snapshot. Its seq covers exactly the snapshot buffer. */
export class OutputGate {
  private pending: TerminalOutput[] = []
  private loading = true
  private last = -1

  constructor(private readonly write: (data: string) => void) {}

  begin() { this.loading = true; this.pending = [] }

  receive(event: TerminalOutput) {
    if (!Number.isSafeInteger(event.seq) || event.seq < 0) return
    if (this.loading) { this.pending.push(event); return }
    if (event.seq <= this.last) return
    this.last = event.seq
    this.write(event.data)
  }

  snapshot(snapshot: TerminalSnapshot) {
    // Initial/restart buffer is written first; events already included in it are discarded.
    this.write(snapshot.buffer)
    this.last = snapshot.seq
    this.loading = false
    const pending = this.pending.sort((a, b) => a.seq - b.seq)
    this.pending = []
    for (const event of pending) this.receive(event)
  }

  /** Preserve queued events after a failed request; an explicit retry supplies a fresh snapshot. */
  fail() { this.loading = true }
}
