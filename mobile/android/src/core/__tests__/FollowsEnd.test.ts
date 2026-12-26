import { describe, expect, test } from 'vitest'
import { FollowsEnd } from '../FollowsEnd'

/** A FlatList as React Native has it: it says it grew first, and learns its footer's new height after (VirtualizedList.scrollToEnd). */
class List {
  viewport = 600
  offset = 0
  private footer = 0
  private knownFooter = 0
  private frames: (() => void)[] = []
  readonly follow = new FollowsEnd(
    () => this.scrollTo(this.messages + this.knownFooter - this.viewport),
    (then) => this.frames.push(then),
  )

  constructor(private readonly messages: number) {
    this.follow.resized(this.viewport)
    this.follow.grew(this.content)
    this.frame()
  }

  get content(): number {
    return this.messages + this.footer
  }

  get end(): number {
    return this.content - this.viewport
  }

  scrollTo(offset: number): void {
    this.offset = Math.max(0, offset)
    this.follow.scrolled(this.content, this.viewport, this.offset)
  }

  /** The words of a reply, in the footer, get this much taller. */
  write(height: number): void {
    this.footer += height
    this.follow.grew(this.content)
    this.knownFooter = this.footer
    this.frame()
  }

  /** The keyboard comes up, or goes: the messages have less room, or more, and stay where they were. */
  room(viewport: number): void {
    this.viewport = viewport
    this.follow.resized(viewport)
    this.frame()
  }

  private frame(): void {
    for (const then of this.frames.splice(0)) then()
  }
}

describe('the end of a conversation', () => {
  test.each([20, 53, 80, 400])('stays on screen while a reply grows %d at a time', (height) => {
    const list = new List(2000)
    for (let i = 0; i < 6; i++) {
      list.write(height)
      expect(list.offset).toBe(list.end)
    }
  })

  test('is not where someone reading further up is taken', () => {
    const list = new List(2000)
    list.write(80)
    list.scrollTo(300)
    for (let i = 0; i < 6; i++) list.write(80)
    expect(list.offset).toBe(300)
    // Back at the end, it follows again.
    list.scrollTo(list.end)
    list.write(80)
    expect(list.offset).toBe(list.end)
  })

  test('stays on screen when the keyboard comes up, and when it goes', () => {
    const list = new List(2000)
    list.room(300)
    expect(list.offset).toBe(1700)
    list.room(600)
    expect(list.offset).toBe(1400)
  })

  test('is not where the keyboard takes someone reading further up', () => {
    const list = new List(2000)
    list.scrollTo(300)
    list.room(300)
    expect(list.offset).toBe(300)
  })
})
