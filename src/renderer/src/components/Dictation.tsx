// Shared by the message composer and the question card. Neither needs to load the other.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { L } from '../../../shared/lang'
import { cancelTranscribe, transcribe, useStore, voiceStatus } from '../store'
import { canRecord, NoSound, record, type Recording } from '../voice'
import { useVoice, VoicePopover } from './VoiceSetup'
import { Icon } from './ui'

type DictationState = 'idle' | 'starting' | 'recording' | 'transcribing'
type DictationControls = { press: () => void; release: () => void; stop: () => void; cancel: () => void; startedAt: () => number }

const NOT_READY = (): string => L('ui.conversation.toDictateClickTheMicrophone')
const SHORT_MS = 300
const HOLD_MS = 400 // held at least this long, letting go ends it (push to talk); a click starts it, the next one ends it

// Click to record, click again to transcribe (or hold and let go). The text goes to the field to be reviewed, never sent:
// dictation gets names wrong, and a message sets an agent working.
export function useDictation(insert: (text: string) => void, setNote: (note: string) => void, conversationId: string): [DictationState, DictationControls] {
  const [state, setState] = useState<DictationState>('idle')
  const rec = useRef<Recording | null>(null)
  const startedAt = useRef(0)
  const job = useRef<string | null>(null)
  const released = useRef(false)
  const attempt = useRef(0) // a microphone that opens after this one was given up on gets closed
  const platform = useStore((s) => s.platform)

  const cancel = (): void => {
    released.current = true
    rec.current?.cancel()
    rec.current = null
    if (job.current) void cancelTranscribe(job.current)
    job.current = null
    setState('idle')
  }

  const stop = (): void => {
    released.current = true
    const r = rec.current
    if (!r) return
    rec.current = null
    if (Date.now() - startedAt.current < SHORT_MS) {
      r.cancel()
      setState('idle')
      setNote(L('ui.conversation.tooShortClickSpeakAndClick'))
      return
    }
    setState('transcribing')
    const id = crypto.randomUUID()
    job.current = id
    void r
      .stop()
      .then((audio) => transcribe(id, audio))
      .then(
        (said) => {
          if (job.current !== id) return
          if (said) insert(said)
          else setNote(L('ui.conversation.iDidntHearAnythingInThat'))
        },
        (e: unknown) => {
          if (job.current !== id) return
          if (e instanceof NoSound)
            setNote(
              platform === 'mac'
                ? L('ui.conversation.noSoundCameFromTheMicrophone')
                : L('ui.conversation.noSoundCameFromTheMicrophone2')
            )
          else setNote(e instanceof Error ? e.message.replace(/^Error invoking.*?: /, '') : String(e))
        }
      )
      .finally(() => {
        if (job.current !== id) return
        job.current = null
        setState('idle')
      })
  }

  const start = (): void => {
    if (state !== 'idle') return
    released.current = false
    const mine = ++attempt.current
    setNote('')
    setState('starting')
    void voiceStatus()
      .then((status) => {
        if (!status.ready) throw new Error(NOT_READY())
        return record()
      })
      .then(
        (r) => {
          if (mine !== attempt.current) return r.cancel()
          // Let go while the microphone was still opening: nothing to record.
          if (released.current) {
            r.cancel()
            setState('idle')
            return
          }
          rec.current = r
          startedAt.current = Date.now()
          setState('recording')
        },
        (e: unknown) => {
          if (mine !== attempt.current) return
          setState('idle')
          const name = e instanceof Error ? e.name : ''
          setNote(
            name === 'NotAllowedError'
              ? platform === 'mac'
                ? L('ui.conversation.microphoneIsBlockedAllow')
                : L('ui.conversation.microphoneIsBlockedAllow2')
            : name === 'NotFoundError' ? L('ui.conversation.iCouldntFindAMicrophone')
            : e instanceof Error ? e.message.replace(/^Error invoking.*?: /, '') : String(e)
          )
        }
      )
  }

  useEffect(() => cancel, [conversationId]) // leaving the conversation drops what's going on

  // The key can be let go anywhere, and no event reaches the field after the window loses focus.
  // A press starts it, or ends one going on. Let go after holding it a while ends it too.
  const pressedAt = useRef(0)
  const toggled = useRef(false) // this press ended a recording: its release does nothing
  const press = (): void => {
    if (state === 'recording' || state === 'starting') return (toggled.current = true), stop()
    if (state !== 'idle') return
    toggled.current = false
    pressedAt.current = Date.now()
    start()
  }
  const release = (): void => {
    if (toggled.current || !pressedAt.current) return
    const held = Date.now() - pressedAt.current
    pressedAt.current = 0
    if (held >= HOLD_MS) stop()
  }

  const listening = state === 'starting' || state === 'recording'
  useEffect(() => {
    if (!listening) return
    // the key can be let go anywhere; Esc drops it from anywhere
    const up = (e: KeyboardEvent): void => {
      if (e.code === 'Space') release()
    }
    const esc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') cancel()
    }
    // held when the window lost focus: no release will come, so that's the end of it
    const blur = (): void => {
      if (pressedAt.current && Date.now() - pressedAt.current >= HOLD_MS) release()
    }
    document.addEventListener('keyup', up)
    document.addEventListener('keydown', esc)
    window.addEventListener('blur', blur)
    return () => {
      document.removeEventListener('keyup', up)
      document.removeEventListener('keydown', esc)
      window.removeEventListener('blur', blur)
    }
  }, [listening])

  return [state, { press, release, stop, cancel, startedAt: () => startedAt.current }]
}

// `clock={false}`: where the button sits inside a field, the time goes elsewhere (the decisions card's footer).
export function VoiceButton({ controls, state, clock = true }: { controls: DictationControls; state: DictationState; clock?: boolean }): ReactNode {
  const platform = useStore((s) => s.platform)
  const hidden = useStore((s) => !!s.settings.voice?.hidden)
  const status = useVoice()
  const [open, setOpen] = useState(false)
  // Once it's turned on from the balloon, the balloon says how to use it, then gets out of the way.
  if (!canRecord() || hidden || !status) return null // no secure context, or the person hid it
  if (!status.ready)
    return (
      <span className="voice-wrap">
        <button
          className={`icon-btn voice-btn is-off ${status.downloading ? 'is-loading' : ''}`}
          aria-label={L('ui.conversation.dictateMessages')}
          aria-expanded={open}
          title={status.downloading ? L('ui.conversation.downloadingTheVoiceModel') : L('ui.conversation.dictateMessagesTurnOn')}
          onClick={() => setOpen(!open)}
        >
          <Icon name="mic" size={15} />
        </button>
        {open && <VoicePopover status={status} onClose={() => setOpen(false)} />}
      </span>
    )
  if (open)
    return (
      <span className="voice-wrap">
        <button className="icon-btn voice-btn" aria-label={L('ui.conversation.dictateMessages')} onClick={() => setOpen(false)}>
          <Icon name="mic" size={15} />
        </button>
        <VoicePopover status={status} onClose={() => setOpen(false)} />
      </span>
    )
  if (state === 'transcribing')
    return (
      <button className="btn btn--xs" title={L('ui.conversation.cancel')} onClick={controls.cancel}>
        {L('ui.conversation.transcribing')} <Icon name="x" size={11} />
      </button>
    )
  const on = state === 'recording'
  return (
    <span className="voice-wrap">
      <button
        className={`icon-btn voice-btn ${on ? 'is-recording' : ''}`}
        aria-label={on ? L('ui.conversation.finishAndTranscribe') : L('ui.conversation.speak')}
        aria-pressed={on}
        title={on ? L('ui.conversation.clickToFinishEscCancels') : L('ui.conversation.clickToSpeakAndAgainToFinish', { platform })}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          controls.press()
        }}
        onPointerUp={controls.release}
        onPointerCancel={controls.cancel}
        onContextMenu={(e) => e.preventDefault()}
      >
        <Icon name="mic" size={15} />
      </button>
      {on && clock && <RecordingClock since={controls.startedAt()} />}
    </span>
  )
}

// While it records: for how long, and how to end it.
export function RecordingClock({ since }: { since: number }): ReactNode {
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 500)
    return () => clearInterval(t)
  }, [])
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000))
  return (
    <span className="voice-clock" aria-live="off">
      <i />
      {Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}
      <span className="muted"> · {L('ui.conversation.clickToFinish')}</span>
    </span>
  )
}
