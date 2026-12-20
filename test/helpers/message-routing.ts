// The same conversation through the reference Runner and the server. Check the persisted
// transcript, including the distinction between where a person writes and an agent answers.
import { expect } from 'vitest'
import type { Message } from '../../src/shared/types'

export async function checkTeamThread(send: (text: string, replyTo?: string) => Promise<Message[]>): Promise<void> {
  const plain = await send('texto com `@leo`')
  expect(plain.map((m) => m.author.kind)).toEqual(['person'])
  const first = await send('  /goal @LEO confira @leo  ')
  expect(first.map((m) => m.author.kind)).toEqual(['person', 'agent'])
  const [request, answer] = first
  expect(request!.text).toBe('@LEO confira @leo')
  expect(request!.threadId).toBeUndefined()
  expect(answer!.threadId).toBe(request!.id)
  const again = await send('@leo e agora?', answer!.id)
  expect(again.map((m) => m.author.kind)).toEqual(['person', 'agent'])
  expect(again.map((m) => m.threadId)).toEqual([request!.id, request!.id])
}
