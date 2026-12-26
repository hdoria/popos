import type { Ending } from '../core/Proposals';
import { t } from './L10n';

/** How a proposal ended, in words. */
export function endingWords(ending: Ending): string {
  const words: Record<Ending, string> = {
    channelDone: t('Canal criado.'),
    taskDone: t('Está no seu quadro.'),
    routineDone: t('Está ligada, nas suas rotinas.'),
    pageDone: t('Está na wiki.'),
    documentDone: t('Está na pasta.'),
    documentDoneWaits: t('Foi para a pasta, onde o que você salva aguarda a aprovação de um administrador.'),
    memoryDone: t('Guardado. Você pode mudar ou apagar na página Memória.'),
    serviceDone: t('O serviço confirmou.'),
    channelFailed: t('Nada foi criado: esse nome já é de um canal que você lê.'),
    taskFailed: t('Nada foi salvo: seu quadro está cheio. Tire uma tarefa e peça de novo ao agente.'),
    routineFailed: t('Nada foi criado: esse agente já tem todas as rotinas que pode rodar, ou a data já passou.'),
    pageFailed: t('Nada foi salvo: a wiki já tem uma página com esse título ou não tem espaço para mais páginas.'),
    pageEditFailed: t('Nada foi salvo: a wiki não aceitou essa mudança. Peça de novo ao agente.'),
    documentFailed: t('Nada foi salvo: não há espaço para mais um arquivo, ou a pasta não aceitou este.'),
    memoryFailed: t('Nada foi guardado: este agente já guarda o máximo de memórias desta conversa. Apague uma na página Memória e peça de novo.'),
    serviceFailed: t('Não deu certo: não foi possível falar com o serviço, ou ele respondeu com um erro.'),
    refusedCreated: t('Você recusou. Nada foi criado.'),
    refusedSaved: t('Você recusou. Nada foi salvo.'),
    refusedKept: t('Você recusou. Nada foi guardado.'),
    refusedSent: t('Você recusou. Nada foi enviado.'),
    expiredCreated: t('Expirou sem decisão. Nada foi criado.'),
    expiredSaved: t('Expirou sem decisão. Nada foi salvo.'),
    expiredKept: t('Expirou sem decisão. Nada foi guardado.'),
    expiredSent: t('Expirou sem decisão. Nada foi enviado.'),
    revokedCreated: t('Nada foi criado: seu acesso mudou antes da aprovação.'),
    revokedSaved: t('Nada foi salvo: o seu acesso, ou o do agente, mudou antes da aprovação.'),
    revokedKept: t('Nada foi guardado: seu acesso mudou antes da aprovação.'),
    revokedSent: t('Nada foi enviado: o acesso a este serviço mudou antes da execução.'),
    pageChanged: t('Nada foi salvo: a página mudou depois que o agente leu. Peça de novo, e ele parte da página como está agora.'),
    documentChanged: t('Nada foi salvo: depois da proposta, a pasta foi movida, renomeada ou apagada, ou mudou quem a vê, quem pode mudá-la ou quais agentes a leem. Peça de novo.'),
    serviceChanged: t('Nada foi enviado: o serviço mudou esta ferramenta depois da proposta. Peça de novo ao agente.'),
    serviceRunning: t('Executando no serviço agora.'),
    serviceUnknown: t('O resultado é desconhecido: foi enviado, mas o serviço não confirmou. Confira lá antes de pedir de novo. Não será enviado outra vez.'),
    serviceReconnected: t('Nada foi enviado: alguém entrou de novo neste serviço depois da proposta, talvez com outra conta. Peça de novo ao agente.'),
    serviceBlocked: t('Nada foi enviado: este serviço, ou o endereço que renova a entrada dele, não está entre os destinos que a sua equipe permite. O dono ou um administrador pode incluir, e aí é só pedir de novo ao agente.'),
    unseen: t('Este pedido terminou, mas esta versão do app não mostra como. Confira no computador.'),
  };
  return words[ending];
}

const WELL: ReadonlySet<Ending> = new Set(['channelDone', 'taskDone', 'routineDone', 'pageDone', 'documentDone', 'documentDoneWaits', 'memoryDone', 'serviceDone', 'serviceRunning', 'refusedCreated', 'refusedSaved', 'refusedKept', 'refusedSent']);

/** As asked, or on its way. */
export const endsWell = (ending: Ending): boolean => WELL.has(ending);
