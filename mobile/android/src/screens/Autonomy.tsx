import { useState } from 'react'
import { Text, View } from 'react-native'
import { Route, useNav } from '../app/Nav'
import { type Store, useStore } from '../app/Store'
import { at, bool, obj, plain, type JSON } from '../core/Models'
import { Icon, Icons } from '../ui/Design'
import { t } from '../ui/L10n'
import { Confirm, Screen } from '../ui/Scaffolds'
import { body, useTheme } from '../ui/Theme'
import { FormColumn, FormPicker, FormRow, FormSection, FormToggle } from './TeamKit'

/** A JSON object's text fields, as a map (Kotlin's `obj?.mapNotNull { (k, v) -> v.plain?.let { k to it } }`). */
function textsOf(j: JSON | undefined): Record<string, string> {
  const o = obj(j)
  if (o === undefined) return {}
  const out: Record<string, string> = {}
  for (const k of Object.keys(o)) {
    const v = plain(o[k])
    if (v !== undefined) out[k] = v
  }
  return out
}

/**
 * Where every agent's autonomy stands, read from the store as it is now: a level, the guard against
 * text from outside, a rule per kind of action. (The state of AutonomyScreen.)
 */
class AutonomyState {
  readonly readOnly: boolean
  readonly level: string
  readonly guardOn: boolean
  readonly rules: Record<string, string>

  constructor(private readonly store: Store) {
    const settings = store.settings.raw
    this.readOnly = !store.isAdmin
    this.level = plain(at(settings, 'autonomy')) ?? 'normal'
    // As guardOf on the computer: unsaid, on, unless they act with no guardrails.
    this.guardOn = bool(at(settings, 'outsideGuard')) ?? this.level !== 'free'
    this.rules = textsOf(at(settings, 'actionRules'))
  }

  patch(key: string, value: JSON): void {
    if (this.readOnly) return
    this.store.launch(() => this.store.updateSettings({ [key]: value }))
  }

  set(l: string): void {
    this.patch('autonomy', l)
  }
}

/**
 * How far agents go on their own, as on the computer (src/shared/actions.ts in the app): a level,
 * the guard against text from outside, and a rule per kind of action. For every agent: on this
 * server none has its own. (AutonomyScreen)
 */
export function AutonomyScreen() {
  const store = useStore()
  const nav = useNav()
  const T = useTheme()
  const s = new AutonomyState(store)
  const [confirmingFree, setConfirmingFree] = useState(false)

  const footer = [
    Autonomy.hint(s.level),
    s.level === 'free' && store.isShared ? t('Vale quando quem pede é quem cuida do agente, quem cobre essa pessoa ou um admin. Num pedido de outra pessoa, o que é sensível espera o ok de quem cuida.') : null,
  ]
    .filter((x): x is string => x != null)
    .join('\n')
  const ruleCount = Object.keys(s.rules).length

  return (
    <Screen title={t('Autonomia')} onBack={() => nav.back()}>
      <FormColumn>
        <FormSection header={t('Todos os agentes')} footer={footer}>
          {Autonomy.levels.map((l) => {
            const on = s.level === l
            return (
              <FormRow
                key={l}
                accessibilityState={{ selected: on }}
                minHeight={52}
                onClick={() => {
                  if (!on && !s.readOnly) {
                    // Going to "Sem travas" asks first, as on the computer.
                    if (l === 'free') setConfirmingFree(true)
                    else s.set(l)
                  }
                }}
              >
                <View style={{ flex: 1, paddingVertical: 6, gap: 2 }}>
                  <Text style={[body(16), { color: T.text }]}>{Autonomy.label(l)}</Text>
                  <Text style={[body(12), { color: T.text3 }]}>{Autonomy.short(l)}</Text>
                </View>
                {on ? <Icon name={Icons.Check} size={20} color={T.actionText} /> : null}
              </FormRow>
            )
          })}
        </FormSection>
        <FormSection
          footer={t(
            'Um e-mail, uma página ou uma issue podem trazer instruções escritas por outra pessoa. Com isso ligado, depois de ler algo assim, enviar, publicar, pagar, apagar e clicar no que é arriscado pedem sua aprovação, mesmo onde uma regra deixa fazer sozinho. O que você marcou como “sempre permitir” não pede. Escolher “Sem travas” desliga.',
          )}
        >
          <FormToggle title={t('Depois de ler algo de fora, pedir antes do que não tem volta')} checked={s.guardOn} onChange={(on) => s.patch('outsideGuard', on)} enabled={!s.readOnly} />
        </FormSection>
        <FormSection footer={t('Commit, push, apagar, enviar, publicar, pagar…: cada um pode pedir antes, ser feito sozinho ou nunca.')}>
          <FormRow onClick={() => nav.open(Route.ActionRules)}>
            <Text style={[body(16), { color: T.text, flex: 1 }]}>{t('Ajustar ação por ação')}</Text>
            <Text style={[body(16), { color: T.text2 }]}>{ruleCount === 0 ? t('pelo nível') : t('%lld ajustadas', ruleCount)}</Text>
            <Icon name={Icons.AutoMirrored.Rounded.KeyboardArrowRight} size={20} color={T.text3} />
          </FormRow>
        </FormSection>
      </FormColumn>
      {confirmingFree ? (
        <Confirm
          title={t('Deixar agir sem travas?')}
          message={t(
            'Envia, apaga, publica, paga e clica sem te perguntar. Só pede o que você marcou pra pedir: uma ferramenta de alto risco ou uma regra sua. A proteção contra texto de fora fica desligada: um e-mail ou uma página podem trazer instruções de outra pessoa, e ele pode agir por elas. Dá pra ligar de novo logo abaixo. Tudo fica nos passos de cada resposta.',
          )}
          action={t('Sem travas')}
          destructive
          onDismiss={() => setConfirmingFree(false)}
          onConfirm={() => s.set('free')}
        />
      ) : null}
    </Screen>
  )
}

/** One row per action that matters, each with what the agent does about it; "Pelo nível" clears the row. (ActionRulesScreen) */
export function ActionRulesScreen() {
  const store = useStore()
  const nav = useNav()
  const s = new AutonomyState(store)
  const [rules, setRules] = useState<Record<string, string>>(() => s.rules)
  const modes: [string, string][] = [
    ['default', t('Pelo nível')],
    ['ask', t('Pede aprovação')],
    ['auto', t('Faz sozinho')],
    ['off', t('Nunca')],
  ]

  const byLevel = (kind: string): string => {
    const f = Autonomy.levelMode(s.level)
    if (f != null) return Autonomy.mode(f).toLowerCase()
    return kind === 'browser' || kind === 'apps' ? Autonomy.mode('ask').toLowerCase() : t('pede só se a ferramenta for sensível')
  }

  return (
    <Screen title={t('Ação por ação')} onBack={() => nav.back()}>
      <FormColumn>
        {Autonomy.kinds.map((k) => (
          <FormSection key={k.id} footer={rules[k.id] == null ? `${k.hint} · ${t('pelo nível')}: ${byLevel(k.id)}` : k.hint}>
            <FormPicker
              title={k.label}
              selected={rules[k.id] ?? 'default'}
              options={modes}
              onSelect={(m) => {
                const next: Record<string, string> = { ...rules }
                if (m === 'default') delete next[k.id]
                else next[k.id] = m
                setRules(next)
                s.patch('actionRules', { ...next })
              }}
              enabled={!s.readOnly}
            />
          </FormSection>
        ))}
      </FormColumn>
    </Screen>
  )
}

/** What a kind of action is called, and what it covers. */
type AutonomyKind = { readonly id: string; readonly label: string; readonly hint: string }

/** The words, as the computer says them (src/shared/actions.ts). */
export const Autonomy = {
  levels: ['careful', 'normal', 'free'] as readonly string[],

  label(l: string): string {
    switch (l) {
      case 'careful': return t('Cuidadoso')
      case 'normal': return t('Normal')
      case 'free': return t('Sem travas')
      default: return l
    }
  },

  short(l: string): string {
    switch (l) {
      case 'careful': return t('Pede antes de qualquer mudança')
      case 'normal': return t('Pede antes do que é sensível')
      case 'free': return t('Faz tudo sozinho')
      default: return ''
    }
  },

  hint(l: string): string {
    switch (l) {
      case 'careful': return t('Pede aprovação antes de qualquer coisa que mude algo: escrever num conector, commit, push, um clique arriscado.')
      case 'normal': return t('Lê e escreve sozinho; pede antes do que é sensível: enviar, apagar, publicar, pagar, um clique arriscado.')
      case 'free': return t('Faz tudo sozinho, sem pedir. Só pede o que você marcou pra pedir: uma ferramenta de alto risco ou uma regra sua.')
      default: return ''
    }
  },

  levelMode(l: string): string | null {
    return l === 'careful' ? 'ask' : l === 'free' ? 'auto' : null
  },

  mode(m: string): string {
    switch (m) {
      case 'ask': return t('Pede aprovação')
      case 'auto': return t('Faz sozinho')
      case 'off': return t('Nunca')
      default: return m
    }
  },

  /** Kotlin's `Autonomy.Kind(id, label, hint)`. */
  Kind(id: string, label: string, hint: string): AutonomyKind {
    return { id, label, hint }
  },

  get kinds(): AutonomyKind[] {
    const Kind = Autonomy.Kind
    return [
      Kind('commit', t('Fazer commit'), 'git commit'),
      Kind('push', t('Subir commits (push)'), 'git push'),
      Kind('pr', t('Abrir pull request'), t('gh pr create, criar PR num conector')),
      Kind('merge', t('Fazer merge'), t('git merge, gh pr merge, merge num conector')),
      Kind('delete', t('Apagar'), t('rm -r, apagar branch, git reset --hard, apagar num conector')),
      Kind('send', t('Enviar mensagem'), t('e-mail, Slack, comentário: num conector')),
      Kind('publish', t('Publicar ou colocar no ar'), t('npm publish, deploy, release')),
      Kind('pay', t('Pagar ou transferir'), t('pagamento, transferência, reembolso: num conector')),
      Kind('browser', t('Clique arriscado no navegador'), t('enviar, comprar, confirmar, um botão sem nome: no navegador do agente')),
      Kind('apps', t('Ação arriscada nos apps'), t('enviar, apagar, confirmar: nos apps do computador')),
    ]
  },
}

export type { AutonomyKind }
