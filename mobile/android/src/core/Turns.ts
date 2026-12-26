/** One change at a time for each thing: a second tap while the first is on its way does nothing, and each lets go only of its own. */
export class Turns {
  private readonly going = new Set<string>()

  has(id: string): boolean {
    return this.going.has(id)
  }

  /** What `work` brought, or null when that one has a change on its way already. */
  async run<T>(id: string, work: () => Promise<T>): Promise<T | null> {
    if (this.going.has(id)) return null
    this.going.add(id)
    try {
      return await work()
    } finally {
      this.going.delete(id)
    }
  }
}
