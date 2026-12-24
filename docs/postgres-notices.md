# O que há para ler em "Pra você" no PostgreSQL

"Pra você" tem duas partes. A primeira pede uma decisão: perguntas, ações à espera de aprovação e documentos. A segunda só pede leitura: mensagens de canal que chamam a pessoa pelo nome e respostas nas threads que ela segue. Este documento trata da segunda. A primeira está em [Inbox](postgres-agents.md#inbox).

Quem recebe está em `src/core/postgres/notices.ts`; a lista e a leitura, em `src/core/postgres/notices-to-read.ts`; a tela, em `src/renderer/src/components/Notices.tsx`.

## Quem recebe

| Mensagem num canal | Quem recebe |
| --- | --- |
| Chama alguém com `@nome`, dentro ou fora de uma thread | Quem foi chamado, se lê o canal |
| Responde numa thread | Quem segue a thread |

Segue uma thread quem escreveu a primeira mensagem, quem escreveu nela e quem foi chamado nela. Não há botão para seguir ou deixar de seguir.

- Ninguém recebe aviso do que escreveu. Quem é chamado numa thread que já segue recebe um aviso só, o de menção.
- `@nome` segue as regras do resto do chat (`src/core/person-mentions.ts`): vale o primeiro nome, o nome inteiro ou o nome sem espaços, fora de trechos de código. O nome de duas pessoas, ou o que um agente usa, não chama ninguém.
- Um agente também chama e responde. Se a resposta dele avisa só algumas pessoas, só elas recebem.
- Uma rotina não avisa por aqui: ela tem a própria lista de quem é avisado.
- Conversas entre duas pessoas e conversas com um agente ficam de fora, porque já têm a própria contagem.

## O que a pessoa vê

As 100 mensagens mais novas ainda não lidas, com quem escreveu, o canal, a hora e até 200 caracteres do texto. Se houver outras, a tela diz. Abrir uma leva à mensagem ou à thread em que ela está.

O número no botão "Pra você" continua a contar só o que espera uma decisão. O que há para ler acende um ponto, sem número, quando não há decisão pendente.

## Quando fica lida

| O que a pessoa faz | O que fica lido |
| --- | --- |
| Abre o canal | O que a chamou fora das threads |
| Abre a thread, ou está com ela aberta quando a resposta chega | Tudo daquela thread |
| Usa "Marcar como lido" ou "Marcar tudo como lido" | A mensagem, ou as da lista |

Abrir o canal não lê as threads, porque elas ficam fechadas nele. Uma thread só conta como aberta quando a mensagem que a começou está na tela.

A leitura fica no banco, e não no aparelho. Depois do commit, as outras páginas da pessoa recebem o evento `inbox` e leem a lista de novo. O evento não leva texto.

`readNotices` recebe `{ ids }`, com até 100 ids de mensagem, ou `{ threadId }`, que vale para a thread inteira, também para o que passou das 100 da lista. O servidor usa a pessoa que entrou e só mexe nos avisos dela. Um id que não existe, já lido ou de outra pessoa tem a mesma resposta: nada muda.

## Quem perde o acesso

O aviso não guarda o texto. Ele aponta para a mensagem, e cada leitura da lista confere de novo se a pessoa lê aquela conversa. Quem sai do canal, perde o acesso a ele ou é suspenso deixa de ver o aviso e o trecho na mesma hora, também com a página aberta. Se o acesso volta, o que não tinha sido lido volta com ele.

- O que é de um canal arquivado sai da lista e volta com ele.
- Mensagens anteriores ao limite do histórico do time, e respostas em threads que começaram antes dele, só aparecem para o dono, porque só ele as abre.
- Apagar a mensagem ou a conversa apaga os avisos. Apagar os dados de uma pessoa removida apaga os dela.

## Dados

A migração `0070_message_notices.sql` cria `message_notices`, com uma linha por pessoa e mensagem. A linha é gravada na mesma transação da mensagem: se a mensagem não fica, o aviso também não.

O que foi dito antes da atualização não gera aviso.

O aviso já lido continua na tabela, porque é ele que diz quem foi chamado numa thread e por isso a segue.
