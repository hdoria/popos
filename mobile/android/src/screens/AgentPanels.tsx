import { useEffect, useRef, useState } from 'react';
import { Refusal, useStore } from '../app/Store';
import type { Message } from '../core/Models';
import type { OpenSummary } from '../core/Summaries';
import { Icons } from '../ui/Design';
import { t } from '../ui/L10n';
import { FormButton, FormColumn, FormError, FormField, FormSection, FormSheet } from './TeamKit';

/**
 * A conversation's (or a thread's) summary: what the agents remember of the older part. Edit it, or
 * have it redone now. (SummarySheet)
 */
export function SummarySheet({ conversationId, threadRoot, onDismiss }: { conversationId: string; threadRoot: Message | null; onDismiss: () => void }) {
  const store = useStore();
  const [open, setOpen] = useState<OpenSummary | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two quick taps are one: the state above only holds from the next render on.
  const sending = useRef(false);

  // As it is now: a channel's isn't in the conversation, and a change goes with the one it was made on.
  useEffect(() => {
    let gone = false;
    store.launch(async () => {
      try {
        const now = await store.openSummary(conversationId, threadRoot);
        if (gone) return;
        setOpen(now);
        setText(now.text);
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        if (!gone) setError(t('Não consegui carregar o resumo. %@', e.why));
      }
    });
    return () => { gone = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Closes once the server kept it; a refusal or no connection shows here, with the text still typed.
  const save = () => {
    if (open === null || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    store.launch(async () => {
      try {
        await store.saveSummary(open, text);
        setBusy(false);
        onDismiss();
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        sending.current = false;
        setBusy(false);
        setError(t('Não consegui salvar. %@', e.why));
      }
    });
  };

  const summarize = () => {
    if (open === null || sending.current) return;
    sending.current = true;
    setSummarizing(true);
    setError(null);
    store.launch(async () => {
      try {
        await store.redoSummary(open);
        setSummarizing(false);
        store.notice = t('Resumindo… o novo resumo aparece aqui');
        onDismiss();
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        sending.current = false;
        setSummarizing(false);
        setError(t('Não consegui resumir. %@', e.why));
      }
    });
  };

  const canEdit = open?.canEdit === true;
  return (
    <FormSheet
      onDismiss={onDismiss}
      title={threadRoot == null ? t('Resumo da conversa') : t('Resumo da thread')}
      dirty={open !== null && text !== open.text}
      busy={busy || summarizing}
      confirm={t('Salvar')}
      confirmEnabled={canEdit && !summarizing}
      onConfirm={save}
    >
      <FormColumn>
        <FormSection footer={open !== null && !canEdit ? t('Só quem pode editar o canal pode alterar o resumo.') : t('É o que os agentes lembram da parte mais antiga da conversa. Corrigir aqui muda o que eles sabem.')}>
          <FormField enabled={canEdit} value={text} onValueChange={setText} placeholder={open === null && error === null ? t('Carregando…') : t('Ainda não tem resumo')} singleLine={false} minLines={6} maxLines={20} />
        </FormSection>
        <FormSection>
          <FormButton title={t('Resumir agora')} icon={Icons.AutoAwesome} enabled={canEdit && !busy && !summarizing} busy={summarizing} onClick={summarize} />
        </FormSection>
        {error != null ? <FormError text={error} /> : null}
      </FormColumn>
    </FormSheet>
  );
}
