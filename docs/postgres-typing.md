# Quem está escrevendo, no PostgreSQL

Enquanto alguém escreve num canal ou numa conversa lateral, os outros que leem ali veem a foto e o nome da pessoa embaixo do campo de mensagem: "Bia está escrevendo…". Com duas pessoas aparecem os dois nomes, e com mais aparece quantas são, com as fotos das três primeiras.

A regra fica em `src/core/postgres/typing.ts`, e `src/server/postgres-typing.ts` a liga às páginas.

## Quem fica sabendo

- Só quem lê a conversa agora, e nunca a própria pessoa, nem em outra janela dela. O aviso sai na fila da conversa, para não chegar a quem acabou de ser tirado do canal.
- Numa conversa lateral, só quem lê a mensagem que a começou. Quem entrou depois e não lê aquele trecho do histórico não fica sabendo.
- Ninguém, numa conversa privada com um agente, porque ali só a pessoa lê.
- Ninguém, quando quem escreve não pode enviar mensagens ou quando o canal está guardado.

Abrir a conversa não conta como escrever.

## Como some

O aviso some sozinho, sem que ninguém diga que a pessoa parou. A página repete a chamada a cada 4 segundos enquanto a pessoa digita, e quem recebe mostra por 7 (`src/shared/typing.ts`). Some antes quando a mensagem dela chega, e também se ela perde o acesso ou sai do canal enquanto escreve.

Depois de enviar uma mensagem, a página pode avisar da próxima já aos 2 segundos do último aviso, porque a mensagem que chegou tirou a linha.

O servidor não repassa a mesma pessoa no mesmo lugar duas vezes em menos de 1,5 segundo, nem ouve a mesma pessoa em mais de 8 lugares nesse tempo, somadas as janelas dela. O que passa disso é ignorado antes de entrar na fila da conversa, exista ou não o lugar. Um aviso que esperou 7 segundos ou mais pela vez na fila da conversa não sai, porque a pessoa já pode ter parado. Uma página que ainda está abrindo não recebe o que passou enquanto abria.

## Ocultar a própria escrita

Em **Pessoas**, a opção **Mostrar quando estou escrevendo** vem ligada. Desligada, ninguém é avisado, seja qual for a janela. Desligar não apaga a linha que os outros já veem: ela some sozinha em até 7 segundos. A pessoa continua vendo os outros. A escolha é da conta, e o servidor confere a cada chamada.

O popos não mostra quem está com a página aberta. Quem está escrevendo é a única presença que os outros veem.

## O que fica

Nada. O aviso não é gravado, não é mensagem, não conta como não lida, não manda notificação e não chama agente. No banco fica só a escolha de ocultar, em `people.prefs`, na chave `typingHidden`.

As páginas usam `typing`, com a conversa e, numa conversa lateral, a mensagem que a começou, e `setMyTyping`, para ocultar ou voltar a mostrar.

Os testes estão em `test/postgres-typing.test.ts` e `test/postgres-typing-ui.test.tsx`.
