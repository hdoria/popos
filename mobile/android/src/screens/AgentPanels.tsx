import { useState } from 'react';
import { Refusal, useStore } from '../app/Store';
import type { Message } from '../core/Models';
import { Icons } from '../ui/Design';
import { t } from '../ui/L10n';
import { FormButton, FormColumn, FormError, FormField, FormSection, FormSheet } from './TeamKit';

/**
 * A conversation's (or a thread's) summary: what the agents remember of the older part. Edit it, or
 * have it redone now. (SummarySheet)
 */
export function SummarySheet({ conversationId, threadRoot, onDismiss }: { conversationId: string; threadRoot: Message | null; onDismiss: () => void }) {
  const store = useStore();
  const [original] = useState(() =>
    threadRoot != null ? store.messageById(threadRoot.id)?.threadSummary ?? threadRoot.threadSummary ?? '' : store.conversation(conversationId)?.summary ?? '',
  );
  const [text, setText] = useState(original);
  const [busy, setBusy] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Closes once the server kept it; a refusal or no connection shows here, with the text still typed.
  const save = () => {
    setBusy(true);
    setError(null);
    store.launch(async () => {
      try {
        if (threadRoot != null) await store.request('editThreadSummary', { rootId: threadRoot.id, text });
        else await store.request('editSummary', { conversationId, text });
        setBusy(false);
        onDismiss();
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        setBusy(false);
        setError(t('Não consegui salvar. %@', e.why));
      }
    });
  };

  const summarize = () => {
    setSummarizing(true);
    setError(null);
    store.launch(async () => {
      try {
        if (threadRoot != null) await store.request('summarizeThreadNow', { rootId: threadRoot.id });
        else await store.request('summarizeNow', { conversationId });
        setSummarizing(false);
        store.notice = t('Resumindo… o novo resumo aparece aqui');
        onDismiss();
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        setSummarizing(false);
        setError(t('Não consegui resumir. %@', e.why));
      }
    });
  };

  return (
    <FormSheet
      onDismiss={onDismiss}
      title={threadRoot == null ? t('Resumo da conversa') : t('Resumo da thread')}
      dirty={text !== original}
      busy={busy || summarizing}
      confirm={t('Salvar')}
      confirmEnabled={!summarizing}
      onConfirm={save}
    >
      <FormColumn>
        <FormSection footer={t('É o que os agentes lembram da parte mais antiga da conversa. Corrigir aqui muda o que eles sabem.')}>
          <FormField value={text} onValueChange={setText} placeholder={t('Ainda não tem resumo')} singleLine={false} minLines={6} maxLines={20} />
        </FormSection>
        <FormSection>
          <FormButton title={t('Resumir agora')} icon={Icons.AutoAwesome} enabled={!busy && !summarizing} busy={summarizing} onClick={summarize} />
        </FormSection>
        {error != null ? <FormError text={error} /> : null}
      </FormColumn>
    </FormSheet>
  );
}
