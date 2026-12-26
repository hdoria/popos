import { Pressable, Text, View } from 'react-native';
import { FILE_LIMITS, type FileLimit, type FileOffer, takesTurns } from '../core/AgentFiles';
import { Icon, Icons } from '../ui/Design';
import { t } from '../ui/L10n';
import { body, useTheme } from '../ui/Theme';

const listed = (names: readonly string[]): string => (names.length < 2 ? names.join() : t('%@ e %@', names.slice(0, -1).join(', '), names.at(-1)));

const tooMuch = (over: FileLimit): string => {
  if (over === 'count') return t('Até %lld imagens e PDFs por mensagem vão para o agente.', FILE_LIMITS.count);
  if (over === 'size') return t('Cada imagem ou PDF enviado ao agente pode ter até %lld MB.', FILE_LIMITS.sizeMB);
  return t('As imagens e os PDFs enviados ao agente somam no máximo %lld MB.', FILE_LIMITS.totalMB);
};

/** Above the field: the person lets the agents this message calls have its files, or reads why they can't go. (SendFiles in Chat.swift) */
export function SendFiles({ offer, on, onChange }: { offer: FileOffer; on: boolean; onChange: (on: boolean) => void }) {
  const T = useTheme();
  if (offer.over !== null) return <Text style={[body(12), { color: T.text2, paddingHorizontal: 16 }]}>{tooMuch(offer.over)}</Text>;
  const names = listed(offer.agents.map((a) => a.name));
  const turns = takesTurns(offer);
  const hint = turns
    ? t('Vão para o computador dos agentes só com esta mensagem. Enquanto um usa, o outro responde sem rodar código. O serviço de IA recebe as imagens, os PDFs e o que eles lerem nos outros arquivos.')
    : offer.any
    ? t('Vão para o computador do agente só com esta mensagem. O serviço de IA recebe as imagens, os PDFs e o que o agente ler nos outros arquivos.')
    : t('Vão para o serviço de IA só com esta mensagem, nunca com as anteriores.');
  return (
    <Pressable
      onPress={() => onChange(!on)}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: on }}
      accessibilityHint={hint}
      style={{ alignSelf: 'stretch', minHeight: 44, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', gap: 10 }}
    >
      <Icon name={on ? Icons.CheckCircle : Icons.RadioButtonUnchecked} size={22} color={on ? T.accent : T.text3} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[body(14, 'medium'), { color: T.text }]}>{turns ? t('Enviar os arquivos para %@. Só um por vez roda código', names) : offer.any ? t('Enviar os arquivos para %@', names) : t('Enviar imagens e PDFs para %@', names)}</Text>
        {on ? <Text style={[body(12), { color: T.text2 }]}>{hint}</Text> : null}
      </View>
    </Pressable>
  );
}

/** Under the option: the tick went, and nothing the person did says so. The view is there before it speaks, or a screen reader says nothing. */
export function FilesCleared({ cleared }: { cleared: boolean }) {
  const T = useTheme();
  return (
    <View accessibilityLiveRegion="polite" style={cleared ? { paddingHorizontal: 16 } : { position: 'absolute' }}>
      {cleared ? <Text style={[body(12), { color: T.text2 }]}>{t('Mudou quem receberia os arquivos ou o que pode ir, e a opção de enviar os arquivos foi desmarcada.')}</Text> : null}
    </View>
  );
}
