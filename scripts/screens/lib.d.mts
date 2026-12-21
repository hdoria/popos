import type { Locator, Page } from 'playwright'

export interface ScreenRun {
  area: string | null
  script: string | null
  out: string | null
  size: string | null
  tag: string
  app: string | null
  mode: string
  allowErrors: string[]
  frames?: string[]
  writes?: string[]
}

export interface ScreenBox {
  x: number
  y: number
  w: number
  h: number
}

export interface ScreenMeasurement {
  selector: string
  index: number
  props: Record<string, string | null>
  box: ScreenBox
  frame?: string
  data?: unknown
  note?: string
}

export interface ScreenMeta {
  script?: string
  story?: string
  size?: string
  tag?: string
  area?: string
  mode?: string
  app?: string
  head?: string
  dirty?: boolean
  data?: unknown
}

export const ROOT: string
export const LIB: string
export function libSha256(): string
export function setRun(patch?: Partial<ScreenRun>): void
export function runInfo(): ScreenRun & { lib: string; libSha256: string }
export function parseSize(size: string): { width: number; height: number }
export function measureInPage(input: { selector: string; props?: string[] }): Array<Omit<ScreenMeasurement, 'selector'>>
export function withApp<T>(fixture: {
  channels: string[]
  messages?: unknown[]
  calls: Record<string, (...args: never[]) => unknown>
}, capture: (page: Page) => Promise<T>): Promise<T>
export function shot(target: Page, name: string, element?: string): Promise<string>
export function settle(target: Page, ms?: number): Promise<void>
export function until(target: Page, selector: string, options?: { nth?: number; state?: 'visible' | 'attached' | 'hidden' | 'detached'; timeout?: number }): Promise<Locator>
export function idle(target: Page, options?: { step?: number; quiet?: number; timeout?: number; ms?: number }): Promise<void>
export function measure(target: Page, selector: string, props?: string[], options?: { optional?: boolean }): Promise<ScreenMeasurement[]>
export function writeFrames(out: string, rows: Array<Partial<ScreenMeasurement> & { selector: string }>, meta?: ScreenMeta): string
export function runErrors(): string[]
export function runOutput(): { frames: string[]; framesJson: string[] }
