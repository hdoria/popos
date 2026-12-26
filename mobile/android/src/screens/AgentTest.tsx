import { Text, View } from 'react-native';
import { Refusal, useStore } from '../app/Store';
import { shownInTest } from '../core/AgentForm';
import type { Agent } from '../core/Models';
import { t } from '../ui/L10n';
import { body, useTheme } from '../ui/Theme';
import { FormSection, FormToggle, SmallButton, rememberHaptics } from './TeamKit';

// An agent in test: made, and seen only by who manages agents, until one of them releases it to the team (AgentTest.swift).
// There is no way back to test.

/** Whether a new agent starts in test, where that is offered (Store.testsAgents). */
export function TestFirst({ testing, enabled = true, onChange }: { testing: boolean; enabled?: boolean; onChange: (testing: boolean) => void }) {
  return (
    <FormSection>
      <FormToggle
        title={t('Testar antes de liberar para a equipe')}
        detail={t('Até você liberar, só quem gerencia agentes vê este agente, e ele não lê o que está aberto a todos os agentes.')}
        checked={testing}
        enabled={enabled}
        onChange={onChange}
      />
    </FormSection>
  );
}

/** "Em teste", by the agent's name. */
export function TestBadge({ agent }: { agent: Agent }) {
  const T = useTheme();
  if (!shownInTest(agent)) return null;
  return (
    <View style={{ alignSelf: 'center', backgroundColor: T.panel, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 }}>
      <Text style={[body(12, 'semibold'), { color: T.text2 }]}>{t('Em teste')}</Text>
    </View>
  );
}

/** What being in test means, on its page and over the field of its conversation, with the way out for who may give it. */
export function AgentInTest({ agent }: { agent: Agent }) {
  const store = useStore();
  const T = useTheme();
  const haptics = rememberHaptics();
  if (!shownInTest(agent)) return null;
  const release = () =>
    store.launch(async () => {
      try {
        if (!(await store.releaseAgent(agent.id))) return;
        haptics.success();
        store.notice = t('%@ já está disponível para a equipe.', agent.name);
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        store.problem = e.why;
      }
    });
  return (
    <View style={{ backgroundColor: T.panel, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 10, gap: 8 }}>
      <Text style={[body(14), { color: T.text2 }]}>
        {`${t('Em teste. Só quem gerencia agentes vê %@, e só em conversa privada.', agent.name)} ${t('Até ser liberado, não lê o que está aberto a todos os agentes.')}`}
      </Text>
      {store.releases(agent) ? (
        <View style={{ alignItems: 'flex-start' }}>
          <SmallButton title={t('Liberar para a equipe')} enabled={!store.releasing(agent.id)} style={{ minHeight: 44 }} onClick={release} />
        </View>
      ) : null}
    </View>
  );
}
