import { describe, expect, it } from 'vitest'
import { rank, RECALL_MAX, rankMemories, recallMemories } from '../src/core/memory-search'
import { MEMORY_PROMPT_BUDGET, splitForPrompt, type Memory } from '../src/shared/types'

const mem = (id: string, text: string, confirmedAt: number, scope = 'me'): Memory => ({ id, scope, text, state: 'active', origin: 'me', messageIds: [], createdAt: confirmedAt, confirmedAt })
const filler = (i: number): Memory => mem(`f${i}`, `Nota número ${i} sobre um assunto qualquer do trabalho, ${'longa '.repeat(30)}`, 1_000 + i)

describe('memories past the prompt budget', () => {
  it('keeps the newest in the prompt and the rest for search', () => {
    const small = [mem('a', 'Prefere PR pequeno', 2), mem('b', 'Usa o Linear', 1)]
    expect(splitForPrompt(small)).toEqual({ prompt: [small[0], small[1]], searchable: [] })
    const many = Array.from({ length: 60 }, (_, i) => filler(i))
    const { prompt, searchable } = splitForPrompt(many)
    expect(prompt.reduce((n, m) => n + m.text.length + 1, 0)).toBeLessThanOrEqual(MEMORY_PROMPT_BUDGET)
    expect(prompt[0]!.id).toBe('f59') // newest first
    expect(searchable.length).toBe(60 - prompt.length)
    expect(Math.max(...searchable.map((m) => m.confirmedAt))).toBeLessThan(Math.min(...prompt.map((m) => m.confirmedAt)))
  })

  it('fills the budget exactly and leaves the next memory searchable', () => {
    const old = mem('old', 'O cupom da campanha é ZEBRA', 1)
    const newer = Array.from({ length: 16 }, (_, i) => mem(String(i), 'x'.repeat(499), i + 2))
    const { prompt, searchable } = splitForPrompt([old, ...newer])
    expect(prompt.reduce((n, m) => n + m.text.length + 1, 0)).toBe(MEMORY_PROMPT_BUDGET)
    expect(searchable).toEqual([old])
    expect(rankMemories(searchable, 'cupom campanha')).toEqual([old])
  })
})

describe('memory search', () => {
  it('ranks by the words asked, Portuguese forms included', () => {
    const ms = [
      mem('1', 'Eduardo prefere deploy na sexta pela Vercel', 1),
      mem('2', 'A preferência de café é sem açúcar', 2),
      mem('3', 'O cupom da campanha é ZEBRA', 3),
      mem('4', 'PR sempre pequeno, com descrição em bullets', 4)
    ]
    expect(rankMemories(ms, 'deploys vercel').map((m) => m.id)).toEqual(['1'])
    expect(rankMemories(ms, 'preferencias').map((m) => m.id).sort()).toEqual(['1', '2'])
    expect(rankMemories(ms, 'cafe acucar')[0]!.id).toBe('2') // accents don't matter
    expect(rankMemories(ms, 'pr')[0]!.id).toBe('4') // short words match whole: not "prefere"
    expect(rankMemories(ms, 'pr').map((m) => m.id)).toEqual(['4'])
    expect(rankMemories(ms, 'kubernetes')).toEqual([])
  })

  it('breaks equal scores by the latest confirmation, after stronger matches', () => {
    const recent = mem('recent', 'deploy padrão', 5)
    const reconfirmed = { ...mem('old', 'deploy antigo', 1), confirmedAt: 7 }
    const best = mem('best', 'deploy Vercel', 2)
    expect(rankMemories([recent, reconfirmed, best], 'deploy vercel')).toEqual([best, reconfirmed, recent])
  })

  it('defaults to five results and limits a request to one through ten whole results', () => {
    const notes = Array.from({ length: 12 }, (_, i) => mem(String(i), 'campanha', i))
    const expected = [...notes].reverse()
    expect(rankMemories(notes, 'campanha')).toEqual(expected.slice(0, 5))
    expect(rankMemories(notes, 'campanha', 0)).toEqual(expected.slice(0, 1))
    expect(rankMemories(notes, 'campanha', 2.9)).toEqual(expected.slice(0, 2))
    expect(rankMemories(notes, 'campanha', 99)).toEqual(expected.slice(0, 10))
  })

  it('returns nothing without candidates or search terms', () => {
    const notes = [mem('one', 'deploy', 1)]
    expect(rankMemories([], 'deploy')).toEqual([])
    expect(rankMemories(notes, '')).toEqual([])
    expect(rankMemories(notes, '  /?! ')).toEqual([])
  })

  it('lets thread search break ties by the time of the last message', () => {
    const threads = [{ at: 1, summary: 'Feira de maio' }, { at: 2, summary: 'Feira de junho' }]
    expect(rank(threads, t => t.summary, 'feira', 5, (a, b) => b.at - a.at)).toEqual([threads[1], threads[0]])
  })
})

describe('recallMemories', () => {
  const others = Array.from({ length: 30 }, (_, i) => filler(i))
  const older = [mem('z', 'O cupom da campanha é ZEBRA', 3), mem('v', 'Deploy só na sexta, pela Vercel', 2), mem('n', 'Nota do trabalho com o contador', 1)]
  const ids = (message: string): string[] => recallMemories(older, others, message).map((m) => m.id)

  it('brings what the message is about', () => {
    expect(ids('qual o cupom?')).toEqual(['z'])
    expect(ids('Quando faço os deploys?')).toEqual(['v'])
  })

  it('brings nothing on filler, on a word most memories have, or when nothing matches', () => {
    expect(ids('oi, o que você acha disso?')).toEqual([])
    expect(ids('uma nota do trabalho')).toEqual([])
    expect(ids('kubernetes')).toEqual([])
    expect(ids('')).toEqual([])
  })

  it('takes no memory for being about the message over a word of time or order', () => {
    const dated = [mem('d', 'As notas vão pro contador até o dia 5', 3), mem('h', 'A reunião do time é terça às 10 horas', 2), mem('p', 'A cor principal é laranja', 1)]
    const about = (message: string): string[] => recallMemories(dated, others, message).map((m) => m.id)
    for (const m of ['faz um resumo do dia', 'me avisa em duas horas', 'qual a principal novidade?', 'send me the first one this week']) expect(about(m), m).toEqual([])
    expect(about('que horas é a reunião?')).toEqual(['h'])
  })

  it('asks a long message for more than one word in common', () => {
    const long = 'escreva um texto bonito contando nossa viagem pela Itália, com museus, trens, comida, vinho e praias'
    expect(ids(`${long} e um cupom`)).toEqual([])
    expect(ids(`${long} e o cupom daquela campanha`)).toEqual(['z'])
  })

  it('brings a few at most', () => {
    const many = Array.from({ length: 5 }, (_, i) => mem(`c${i}`, `Cupom número ${i}`, i))
    expect(recallMemories(many, Array.from({ length: 60 }, (_, i) => filler(i)), 'cupom').length).toBe(RECALL_MAX)
  })
})
