import { describe, expect, test } from 'vitest'
import { Told, readBack, type Reading } from '../Decision'
import { ToolProposal } from '../Proposals'

const at = (status: string | null): ToolProposal | null => (status === null ? null : ToolProposal.decode({ id: 'p', tool: 'remember', status, text: 'x' }))

/** Each read as it comes out, and how the proposal is after it. */
const reading = async (accepted: boolean, ...steps: [Reading, string | null][]) => {
  let i = -1
  const { known, proposal } = await readBack(accepted, async () => steps[++i]![0], () => at(steps[i]![1]))
  return [known, proposal?.status ?? null, i + 1]
}

test('one read says how it ended', async () => {
  expect(await reading(true, ['taken', 'done'])).toEqual([true, 'done', 1])
  expect(await reading(false, ['taken', 'done'])).toEqual([true, 'done', 1])
})

test('overtaken by something newer that says it, no other read is needed', async () => {
  expect(await reading(true, ['overtaken', 'done'])).toEqual([true, 'done', 1])
})

test('overtaken by something that says nothing of it, or is from before it, reads again', async () => {
  expect(await reading(true, ['overtaken', null], ['overtaken', null], ['overtaken', 'pending'], ['taken', 'refused'])).toEqual([true, 'refused', 4])
  expect(await reading(false, ['overtaken', 'pending'], ['taken', 'done'])).toEqual([true, 'done', 2])
})

test('one whose decision may never have arrived is believed when it still waits', async () => {
  expect(await reading(false, ['taken', 'pending'])).toEqual([true, 'pending', 1])
})

test('taken by the server and still waiting, it is read three times at most', async () => {
  expect(await reading(true, ['taken', 'pending'], ['taken', 'pending'], ['taken', 'pending'])).toEqual([false, 'pending', 3])
})

test('gone from the answer, or without one, nothing says how it ended', async () => {
  expect(await reading(true, ['taken', null])).toEqual([true, null, 1])
  expect(await reading(true, ['failed', null])).toEqual([false, null, 1])
})

test('overtaken every time, it stops all the same', async () => {
  let reads = 0
  expect(await readBack(true, async () => { reads++; return 'overtaken' }, () => null)).toEqual({ known: false, proposal: null })
  expect(reads).toBe(30)
})

describe('what a bar says of the decisions that ended', () => {
  test('the last one takes the place of the one before', () => {
    const told = new Told()
    expect(told.next(null, 'One.', false)).toBe('One.')
    expect(told.next('One.', 'Two.', false)).toBe('Two.')
  })

  test('one whose answer was lost shares it with whatever comes while it shows, before or after', () => {
    const told = new Told()
    told.next(null, 'Lost.', true)
    expect(told.next('Lost.', 'One.', false)).toBe('Lost. One.')
    expect(told.next('Lost. One.', 'Two.', false)).toBe('Lost. One. Two.')
    expect(told.next(null, 'Three.', false)).toBe('Three.')
    expect(told.next('Three.', 'Lost.', true)).toBe('Three. Lost.')
  })

  test('the same words are said once, and other words in the bar are not kept', () => {
    const told = new Told()
    told.next(null, 'Lost.', true)
    expect(told.next('Lost.', 'Lost.', false)).toBe('Lost.')
    expect(told.next('Something else', 'One.', false)).toBe('One.')
  })
})
