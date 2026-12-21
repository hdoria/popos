import type { Inbox } from './types'

export const JOINED_NOTICE_DAYS = 14
export const NOTICE_MS = JOINED_NOTICE_DAYS * 86_400_000
// A join is still visible at exactly 14 days. Questions and proposals
// expire at the deadline itself.
const noticeEnd = (at: number) => at + NOTICE_MS + 1
export function nextDeadline(inbox: Inbox): number {
  let next = Infinity
  for (const j of inbox.joined ?? []) next = Math.min(next, noticeEnd(j.at))
  for (const q of inbox.questions) next = Math.min(next, q.deadlineAt)
  for (const p of inbox.toolProposals ?? []) next = Math.min(next, p.proposal.expiresAt)
  return next
}

// Filter the current inbox. A dismissal or a loss of access may already
// have removed the item that set the timer.
export function expireInbox(inbox: Inbox, now: number): Inbox {
  const next = {
    ...inbox,
    questions: inbox.questions.filter(q => q.deadlineAt > now),
    ...(inbox.joined ? { joined: inbox.joined.filter(j => noticeEnd(j.at) > now) } : {}),
    ...(inbox.toolProposals ? { toolProposals: inbox.toolProposals.filter(p => p.proposal.expiresAt > now) } : {})
  }
  const deadline = nextDeadline(next)
  if (Number.isFinite(deadline)) next.refreshInMs = deadline - now
  else delete next.refreshInMs
  return next
}
