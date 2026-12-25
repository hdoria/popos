# Avisos com o app fechado, no PostgreSQL

Cada pessoa escolhe, em cada aparelho, se quer ser avisada do que chega quando o app não está aberto. O aviso aparece na tela do celular ou do computador, como o de qualquer aplicativo, e um toque leva à conversa.

A escolha fica em **Pessoas e papéis**, no cartão **Avisos com o app fechado**, com três opções:

| Opção | O que avisa |
| --- | --- |
| Tudo | Toda mensagem que a pessoa ainda não leu. |
| O que é para mim | Pedido de aprovação, pergunta de um agente, menção, resposta em thread que ela acompanha e o que lhe escrevem numa conversa direta, seja pessoa ou agente. |
| Nada | Nenhum aviso. É como todo aparelho começa. |

O navegador só pergunta se pode avisar quando a pessoa escolhe uma das duas primeiras.

## Onde funciona

- Nos navegadores com Web Push, no computador e no Android: Chrome, Edge, Brave, Opera, Samsung Internet e Firefox. O Safari, no Mac.
- O Brave vem com o serviço de avisos do Google desligado, e aí a escolha não é aceita. Ele se liga nas configurações de privacidade do próprio Brave.
- No iPhone e no iPad, só depois de pôr a página na Tela de Início, que é uma regra da Apple. O cartão explica como.
- Só com o endereço em HTTPS. `localhost` também serve, para testar.
- A Apple recusa o aviso de um servidor cujo `TUCANO_URL` tem nome só da rede interna, como `https://chat.internal`: o Safari não é avisado.
- O app de mesa ainda não mostra o cartão nem estes avisos.

Não é preciso conta, chave nem variável nova. O servidor precisa alcançar por HTTPS o serviço de avisos de cada navegador: `fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.notify.windows.com` e `*.push.apple.com`.

## O que sai do servidor

O aviso diz o nome da instalação e uma frase pronta, no idioma do aparelho: "Mencionaram você", por exemplo. Nunca diz quem escreveu, em que canal nem o que escreveu, porque a tela bloqueada é de quem passar por ela.

O serviço do navegador entrega, mas não lê. A frase e o endereço da conversa vão cifrados para aquele aparelho (RFC 8291), sempre com o mesmo tamanho. O serviço fica sabendo que esta instalação avisou aquele aparelho, a que horas e com que urgência. Também percebe quando dois avisos são da mesma conversa, para um tomar o lugar do outro, mas não qual é a conversa.

A cada envio, o servidor diz ao serviço o endereço dele, para quem cuida do serviço saber de quem é: o de `TUCANO_URL` ou, sem ele, aquele em que atende. Quando só a própria máquina responde ali, como em `localhost`, não diz nenhum.

A chave com que o servidor se identifica (RFC 8292) sai da chave do próprio servidor, `server.key`. Ela é a mesma depois de reiniciar ou de restaurar uma cópia. Se a `server.key` for trocada, cada aparelho se inscreve de novo sozinho, na próxima vez que abrir o app.

## Quem é avisado

- Só quem ficou com a mensagem por ler. Quem não lê a conversa, ou não lê aquele trecho do histórico, não é avisado.
- A mensagem de uma rotina que não avisa a pessoa só chega se houver nela uma aprovação ou uma pergunta para ela.
- Não é avisado quem está com a conversa aberta na tela. Outra aba na frente ou o celular bloqueado não contam como tela: o que chega nessa hora fica por ler, e o aparelho avisa.
- Mensagem repetida ou que não gravou não avisa ninguém.

Vários avisos do mesmo tipo e da mesma conversa ocupam um lugar só na tela, com o mais novo. Os que são para a pessoa tocam de novo; os outros trocam em silêncio.

## Quando para

O registro do aparelho fica em `push_devices`, preso à chave com que ele entrou. O registro some na mesma transação em que a pessoa sai, [desconecta o aparelho](postgres-devices.md), é [suspensa](postgres-suspension.md) ou removida, e quando uma cópia é restaurada. Antes de cada envio, também numa nova tentativa, o servidor confere de novo se o registro ainda vale, se a mensagem continua lá e por ler e se a pessoa ainda lê a conversa. O motivo também é o da hora: se o pedido de aprovação já foi decidido e a mensagem segue por ler, o aviso sai como o de uma mensagem comum. O que já foi entregue ao serviço do navegador não volta.

Também apaga o registro o serviço que responde que aquele endereço não existe mais (404 ou 410), e quem entra com outra conta no mesmo navegador e liga os avisos. Se a nova pessoa não ligar, a página cancela a inscrição antiga ao abrir.

## Quando o serviço falha

O envio acontece depois que a mensagem foi gravada e não segura o chat. Cada aviso tem até 3 tentativas, com 10 segundos cada, e espera o prazo que o serviço pedir, até 5 minutos. Quando o prazo vem como uma data, a espera se conta a partir da hora que o serviço põe na mesma resposta; a do servidor só vale se essa faltar ou não se ler. Um aviso mais novo que toma o lugar do que esperava respeita esse mesmo prazo. Se o motivo mudou enquanto ele esperava, vale o prazo pedido para o motivo novo, e ele não sai quando outro mais novo já vai por esse motivo. Quem cede o lugar não volta: se a mensagem mais nova for apagada, ou o motivo dela mudar, antes de o aviso sair, aquele aparelho não é avisado da antiga, que continua por ler no app. Os prazos contam o tempo passado, e acertar o relógio do servidor não os muda. Depois da última tentativa o aviso se perde, e a mensagem continua por ler no app.

São no máximo 8 envios ao mesmo tempo, na instalação toda, e 3 para o mesmo serviço. O que responde em até 2 segundos pode ter mais, até 6, enquanto sobrarem 2 vagas para os outros; se demora ou falha, volta a 3. Assim, um serviço que para de responder atrasa os próprios avisos, não os dos outros.

A fila fica na memória. Se o servidor parar, perde-se o que ainda não tinha saído. O aparelho que estiver sem rede recebe quando voltar, até 24 horas depois.

O log diz só que um serviço recusou, com o código da resposta. O endereço do aparelho e as chaves nunca entram nele.

## As peças

- `src/shared/push.ts`: as opções, os motivos e o que chega ao aparelho.
- `src/core/web-push/`: a cifra, a identidade do servidor, o envio e a fila. Não conhecem o banco.
- `src/core/postgres/push-devices.ts` e `push.ts`: os aparelhos, quem é avisado e por quê.
- `src/server/postgres-push.ts`: `webPush`, com a escolha do aparelho e a chave pública, e `setWebPush`, que a troca. Valem só para o aparelho que fez o pedido.
- `src/server/push-worker.ts`: `/sw.js`, o que o navegador acorda quando um aviso chega. Ele não atende pedido nenhum da página.
- `src/renderer/src/push.ts` e `components/PushCard.tsx`: a inscrição e o cartão.

## O que ainda não avisa

Documento da [wiki](postgres-wiki.md) à espera de aprovação e rotina que falhou aparecem só dentro do app. O aplicativo nativo do celular e o app de mesa também não recebem estes avisos.

## Testes

- `test/web-push.test.ts`: a cifra com o exemplo da RFC 8291, a assinatura, os endereços aceitos, as respostas do serviço e a fila. Sem banco.
- `test/postgres-push.test.ts`: quem é avisado, o que sai, cada jeito de um aparelho parar e o que deixa de valer entre duas tentativas, no PostgreSQL (`POSTGRES_PROOF=1`), com um serviço de mentira.
- `test/push-worker.test.ts`: o que o `/sw.js` mostra e aonde o toque leva.
- `test/push-card-ui.test.tsx`: o cartão e o que a página faz ao abrir.
