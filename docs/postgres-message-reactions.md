# Reações a mensagens no PostgreSQL

Quem lê uma mensagem pode reagir a ela em vez de responder. A reação aparece embaixo da mensagem, com quantas pessoas a puseram e quem são. Quem pôs pode tirar.

As regras ficam em `src/core/postgres/message-reactions.ts`, e `src/server/postgres-message-reactions.ts` as liga às páginas. A lista de reações fica em `src/shared/reactions.ts`: 👍 ✅ 👀 🎉 ❤️ 😂 😮 🙏. É a mesma para todos, e a ordem dela é a ordem na tela.

## Quem pode

| Ação | O que a pessoa precisa ter |
| --- | --- |
| Reagir | Ler a mensagem e poder enviar mensagens. Num canal guardado, ninguém põe reação nova |
| Tirar a própria reação | Ler a mensagem. Vale também num canal guardado e para quem perdeu a permissão de enviar |
| Ver quem reagiu | Ler a mensagem |

Reage-se à mensagem de uma pessoa ou de um agente, em canal ou em conversa lateral, também à própria. As linhas do sistema e os pedidos das rotinas não têm reação, porque não são de ninguém. As conversas privadas com um agente também não, porque ali ninguém mais lê.

Uma mensagem apagada perde as reações que tinha e não recebe outras.

Para quem não lê a mensagem, a recusa é a mesma de uma mensagem que nunca existiu. Isso vale para quem está fora do canal e para o que foi escrito antes do histórico que a pessoa lê.

## O que uma reação não faz

- Não é uma mensagem: não conta como não lida, não manda aviso e não entra na caixa de entrada.
- Não chama agente nenhum, nem na mensagem que cita um.
- Não vai no que os agentes leem, nem nos resumos.

## O que cada página recebe

Cada mudança chega como `message_reactions`, com todas as reações que a mensagem tem agora, só a quem a lê. A página muda quando esse aviso chega, também a de quem reagiu. Repetir uma reação que já está lá, ou tirar uma que não está, não grava nada nem avisa ninguém.

As mudanças de uma conversa entram em fila no servidor, uma depois da outra, e o aviso de cada uma sai antes da seguinte. Por isso, com duas ao mesmo tempo, todas as páginas terminam com a mesma lista. A linha da conversa também fica segura, para que quem está sendo tirado do canal não reaja depois de sair.

As reações vêm junto com a mensagem na abertura, nas páginas antigas do histórico e na conversa lateral, numa consulta só para a página inteira.

## O que fica

As reações de quem perdeu o acesso continuam, com o nome da pessoa, como as mensagens dela. Quem saiu e só reagiu a uma mensagem também continua com o nome à vista de quem lê essa mensagem.

Uma reação que um dia sair da lista continua nas mensagens que já a têm, depois das outras, e quem a pôs ainda pode tirá-la.

## No banco

A migração `0069_message_reactions.sql` cria a tabela `message_reactions`, com uma linha por mensagem, pessoa e reação. As linhas saem do banco junto com a mensagem, também quando quem a escreveu [a apaga](postgres-message-edits.md) e só o lugar dela fica.

As páginas usam `react`, com a mensagem, a reação e se ela fica ou sai.

Os testes estão em `test/postgres-message-reactions.test.ts` e `test/postgres-message-reactions-ui.test.tsx`.
