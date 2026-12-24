// Christmas, as Tucano has it: a hat on the toucan and the agents, lights over the conversation, red
// instead of orange, and a little snow now and then.
// Never on in PopOS: companies work in it, and in red a field in use reads as an error. Everything
// asks here first, so the rest stays as Tucano wrote it and keeps merging cleanly.
export const isHolidaySeason: (d: Date) => boolean = () => false

// Christmas Eve and Christmas Day: a light snow all day long.
export const isChristmasDay = (d: Date): boolean => d.getMonth() === 11 && (d.getDate() === 24 || d.getDate() === 25)

// The person's switch (Settings.holidayDecor, unset is on) and the calendar.
export const holidayOn = (decor: boolean | undefined, d: Date): boolean => decor !== false && isHolidaySeason(d)

// A short snow after the last thing waiting on me is decided: at most this often, so someone
// who decides all day long doesn't get snowed on every few minutes.
export const CLEARED_SNOW_EVERY_MS = 60 * 60 * 1000

// A short snow falls the first time the app opens on a day, when what waits on me goes down to
// nothing (at most once an hour), and whenever someone clicks the toucan's hat.
export function shouldSnowForDay(lastDay: string | null, now: Date): boolean {
  return lastDay !== dayKey(now)
}

export function shouldSnowForCleared(before: number, after: number, lastAt: number | null, now: number): boolean {
  return before > 0 && after === 0 && (lastAt === null || now - lastAt >= CLEARED_SNOW_EVERY_MS)
}

export const dayKey = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
