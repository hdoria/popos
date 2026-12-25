# Reuniões no PostgreSQL

Uma reunião de áudio ou vídeo acontece dentro de uma conversa, e quem lê a conversa pode entrar. Só há uma por conversa.

**Nenhum servidor oferece reuniões ainda.** Este documento descreve as regras, que já estão prontas. Faltam a [porta da mídia e o corte de quem perde o acesso](adr/0015-porta-da-reuniao.md), as telas e a instalação.

As regras ficam em `src/core/postgres/calls.ts`, e `src/server/postgres-calls.ts` as liga às páginas.

## Quem pode

| Ação | O que a pessoa precisa ter |
| --- | --- |
| Iniciar ou entrar | Ler a conversa e poder enviar mensagens nela |
| Sair | Estar na reunião com este aparelho |
| Recusar | Estar sendo chamada |
| Saber que há uma reunião, e quem está nela | Ler a conversa |

Não há reunião em conversa privada com um agente nem em canal guardado. Quem não lê a conversa e tenta entrar recebe a mesma recusa de uma reunião que nunca existiu, mesmo sendo dono ou administrador.

## Conversa entre duas pessoas

Iniciar chama a outra pessoa por 45 segundos. Ela pode entrar ou recusar. Se ninguém atende, ou se quem chamou desiste antes, a conversa ganha a linha "Chamada perdida de" com o nome de quem chamou, que fica como não lida para quem não atendeu. Recusar não deixa linha.

A reunião acaba quando uma das duas sai. Não dá para chamar quem está sem acesso.

## Canal

Ninguém é chamado. Quem lê o canal entra quando quiser, e a reunião dura enquanto houver alguém nela.

## Duas pessoas ao mesmo tempo

Se duas pessoas iniciam juntas, só uma reunião é criada, e as duas ficam nela. Quem inicia onde já existe uma entra nessa.

Cada pessoa participa com um aparelho por vez. Entrar com outro toma o lugar do primeiro, e o pedido de saída do primeiro não vale mais.

## O que cada página recebe

A abertura traz em `calls` as reuniões em andamento nas conversas que a pessoa lê. Depois, cada mudança chega como `call`, com a reunião inteira como está agora, e o fim chega como `call_ended`, com o motivo: `over`, `declined` ou `missed`. Nenhum dos dois diz com que aparelho cada um está.

As páginas usam `startCall`, `joinCall`, `leaveCall` e `declineCall`. `joinCall` só entra na reunião pedida: se ela acabou, não começa outra.

## Quando a mídia falha

A sala de mídia é aberta e fechada fora da transação da conversa, para que um serviço lento ou parado não segure as mensagens.

- **A sala não abre.** Quem iniciou lê que a reunião não começou e que as mensagens continuam funcionando. Ninguém mais fica sabendo.
- **A sala não fecha.** A reunião acaba para as pessoas, e o servidor tenta fechar a sala de novo a cada 5 segundos, também depois de reiniciar. Até confirmar, a conversa não abre outra.

Depois que a sala abre, o servidor confere o acesso de novo antes de avisar alguém. Quem saiu do canal nesse meio-tempo não inicia nada.

## No banco

A migração `0082_calls.sql` cria `calls`, com as reuniões em andamento e as que ainda têm sala por fechar, e `call_people`, com quem está em cada uma ou está sendo chamado. Quando a sala fecha, a linha sai: não fica histórico de quem participou. Só a chamada perdida fica, como mensagem.

Apagar um canal acaba com a reunião dele, e a linha espera a sala fechar. Uma cópia restaurada volta sem ninguém nas reuniões, e as salas que ainda existirem são fechadas quando o servidor inicia.

Os testes estão em `test/postgres-calls.test.ts`.
