import { useEffect, useState, useSyncExternalStore } from 'react';
import { Text, View } from 'react-native';
import { useStore } from '../app/Store';
import type { Routine } from '../core/Models';
import { SourcesShelf, saySources } from '../core/RoutineSources';
import { L10n, t } from '../ui/L10n';
import { body, useTheme } from '../ui/Theme';
import { FormColumn, FormSection, FormSheet, SmallButton } from './TeamKit';

/** What a routine can look up by itself (RoutineSources.swift), read while it's on screen. */
export function RoutineSources({ routine }: { routine: Routine }) {
  const store = useStore();
  const T = useTheme();
  const [shelf] = useState(() => new SourcesShelf(store, routine));
  useSyncExternalStore(shelf.subscribe, shelf.getVersion);
  useEffect(() => store.showsSources(shelf), [store, shelf]);
  if (!store.serves('routineSources')) return null;
  const { failed, sources } = shelf;
  const waiting = store.phase === 'offline' ? t('Sem conexão: tentando de novo') : t('Carregando…');
  const said = sources !== null ? saySources(sources, shelf.shared, t, L10n.isEnglish ? 'en' : 'pt') : { text: failed ? t('Não consegui carregar esta parte.') : waiting, note: null };
  return (
    <FormSection header={t('Fontes')}>
      <View style={{ paddingVertical: 12, gap: 8, alignItems: 'flex-start' }}>
        {/* The same one from the wait to the answer: that's what makes TalkBack say the answer. */}
        <Text accessibilityLiveRegion={failed ? 'assertive' : 'polite'} style={[body(15), { color: failed ? T.danger : sources !== null ? T.text : T.text2 }]}>
          {said.text}
          {said.note !== null ? <Text style={[body(13), { color: T.text2 }]}>{`\n${said.note}`}</Text> : null}
        </Text>
        {failed ? <SmallButton title={t('Tentar de novo')} onClick={() => void shelf.load()} /> : null}
      </View>
    </FormSection>
  );
}

/** For whoever sees a routine and can't change it: what it can look up, and nothing to save. */
export function RoutineSourcesSheet({ routine, onDismiss }: { routine: Routine; onDismiss: () => void }) {
  return (
    <FormSheet onDismiss={onDismiss} title={routine.name} dirty={false}>
      <FormColumn>
        <RoutineSources routine={routine} />
      </FormColumn>
    </FormSheet>
  );
}
