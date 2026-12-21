// What a typed message asks of a job, apart from the job itself: the desktop's jobs (jobs.ts) and the
// PostgreSQL chat both read it from here, so the server never loads the job machinery.

// "/objetivo …" from before: it reads as the message itself, since every message now runs until it's done.
export const withoutGoal = (typed: string): string => {
  const m = /^\s*\/(objetivo|goal)\b\s*([\s\S]*)$/i.exec(typed)
  return m ? m[2]!.trim() : typed
}
