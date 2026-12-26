import { useEffect } from 'react'
import { Text, View } from 'react-native'
import { Route, useNav } from '../app/Nav'
import { useStore } from '../app/Store'
import { type ComputerStanding, mayBeGiven, type Runner } from '../core/Computers'
import { Pill } from '../ui/Design'
import { t, tp } from '../ui/L10n'
import { Screen } from '../ui/Scaffolds'
import { body, useTheme } from '../ui/Theme'
import { LoadFailed } from './Invites'
import { YouList, YouLoading, YouRow, YouRows, YouSection, YouText, YouToggle } from './YouForms'

/** The computer an agent was given, in a word. */
export function computerWord(s: ComputerStanding): string {
  switch (s) {
    case 'ready': return t('Liberado')
    case 'off': return t('Sem conexão')
    case 'refused': return t('Sem isolamento')
    case 'empty': return t('Nenhum ambiente pronto')
  }
}

const RUNNER_WORD = { on: () => t('Conectado'), off: () => t('Sem conexão'), refused: () => t('Sem isolamento') }

/** Why it, or some of it, isn't used. */
function hints(r: Runner): string[] {
  if (!r.connected) return [t('O programa não está rodando ou não alcança este servidor.')]
  return [
    ...(r.refused > 0 ? [tp('%lld ambientes não passaram na conferência de isolamento e não são usados.', r.refused)] : []),
    ...(r.silent > 0 ? [tp('%lld ambientes não responderam à conferência. Eles são conferidos de novo a cada minuto.', r.silent)] : []),
  ]
}

/**
 * Where agents run code, for the owner and administrators: the computers connected to this server and
 * the agents that may use one, as on the page (AgentComputers.tsx). Connecting one is done there: it
 * takes a key to paste where the program runs. (Computers.swift)
 */
export function ComputersScreen() {
  const store = useStore()
  const nav = useNav()
  const T = useTheme()
  const { computers, managesComputers } = store
  const { view } = computers
  const agents = mayBeGiven(store.agents)

  useEffect(() => {
    if (managesComputers) void computers.read()
    else nav.close(Route.Computers)
  }, [computers, managesComputers, nav])

  const RunnerRow = (r: Runner) => (
    <YouRow>
      <View style={{ flex: 1, gap: 3 }}>
        <Text style={[body(16, 'semibold'), { color: T.text }]}>{r.name}</Text>
        {r.connected ? <Text style={[body(13), { color: T.text2 }]}>{r.ready === 0 ? t('Nenhum ambiente pronto') : tp('%lld ambientes prontos', r.ready)}</Text> : null}
        {hints(r).map((hint) => <Text key={hint} style={[body(13), { color: T.text2 }]}>{hint}</Text>)}
      </View>
      <Pill text={RUNNER_WORD[r.standing]()} color={r.well ? T.good : T.warn} />
    </YouRow>
  )

  return (
    <Screen title={t('Computador dos agentes')} onBack={() => nav.back()}>
      <YouList refresh={() => computers.read()}>
        {computers.lost ? <LoadFailed retry={() => void computers.read()} /> : null}
        {view === null && !computers.lost ? <YouLoading /> : null}
        {view !== null ? (
          <>
            <YouSection footer={t('Pra conectar, testar ou remover um computador, abra o Tucano completo, em Pessoas e papéis.')}>
              <YouText text={t('Um lugar isolado, sem rede, para os agentes executarem código e trabalharem em arquivos. Ele roda em um programa separado e fica desligado até você conectar um.')} color={T.text2} />
              {view.runners.length === 0 ? <YouText text={t('Nenhum computador está conectado ainda.')} /> : null}
              <YouRows items={view.runners} row={RunnerRow} keyOf={(r) => r.id} />
            </YouSection>
            {/* What an agent was given stays without any computer, for the next one. */}
            {view.runners.length + view.agents.length > 0 ? (
              <YouSection header={t('Agentes que podem usar')}>
                {/* Before the switches: whoever turns one on reads it first. */}
                <YouText text={t('Nenhum agente pode até você ligar. Quem pede também precisa da permissão “Usar o computador dos agentes”.')} color={T.text2} />
                {agents.length === 0 ? <YouText text={t('Ainda não há agentes.')} /> : null}
                <YouRows
                  items={agents}
                  keyOf={(a) => a.id}
                  row={(a) => {
                    const standing = computers.standing(a)
                    return (
                      <YouToggle
                        title={a.name}
                        subtitle={standing !== null && standing !== 'ready' ? computerWord(standing) : null}
                        checked={computers.allows(a.id)}
                        enabled={!computers.holds(a.id)}
                        onChange={(on) => store.launch(() => store.allowComputer(a.id, on))}
                      />
                    )
                  }}
                />
              </YouSection>
            ) : null}
          </>
        ) : null}
      </YouList>
    </Screen>
  )
}
