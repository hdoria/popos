# Reuniões no PostgreSQL

Uma reunião de áudio ou vídeo acontece dentro de uma conversa, e quem lê a conversa pode entrar. Só há uma por conversa.

O botão de reunião só aparece quando o servidor recebe [as variáveis de reunião](server.md#calls). O comando [`calls-host`](calls-host.md) instala o LiveKit e o serviço de voz.

As regras ficam em `src/core/postgres/calls.ts`, e `src/server/postgres-calls.ts` as liga às páginas. A porta da mídia é `src/server/call-door.ts`, e o serviço de voz é chamado por `src/server/voice-service.ts`. O [ADR 0015](adr/0015-porta-da-reuniao.md) explica por que é assim.

## Quem pode

| Ação | O que a pessoa precisa ter |
| --- | --- |
| Iniciar ou entrar | Ler a conversa e poder enviar mensagens nela |
| Sair | Estar na reunião por esta página |
| Recusar | Estar sendo chamada |
| Saber que há uma reunião, e quem está nela | Ler a conversa |

Não há reunião em canal guardado. Em conversa privada com um agente, só onde [os agentes têm voz](#com-um-agente). Quem não lê a conversa e tenta entrar recebe a mesma recusa de uma reunião que nunca existiu, mesmo sendo dono ou administrador.

## Conversa entre duas pessoas

Iniciar chama a outra pessoa por 45 segundos. Ela pode entrar ou recusar. Se ninguém atende, ou se quem chamou desiste antes, a conversa ganha a linha "Chamada perdida de" com o nome de quem chamou, que fica como não lida para quem não atendeu. Recusar não deixa linha.

A reunião acaba quando uma das duas sai. Não dá para chamar quem está sem acesso.

## Canal

Ninguém é chamado. Quem lê o canal entra quando quiser, e a reunião dura enquanto houver alguém nela.

## Com um agente

Num servidor com `TUCANO_VOICE_BRIDGE_TOKEN`, a pessoa liga para o agente na conversa privada com ele. O [ADR 0019](adr/0019-voz-dos-agentes.md) explica o desenho, o que cada empresa recebe e o custo.

- **Quem pode.** A dona da conversa, enquanto uma mensagem dela ali chamaria o agente. Pausar os agentes, arquivar ou apagar aquele, ou perder o acesso a ele encerra a chamada, pelas mesmas regras de [quem perde o acesso](#quem-perde-o-acesso). Ela acaba também quando a pessoa sai.
- **O que o agente responde na hora.** Uma fala curta, com o modelo e as instruções dele e o texto recente daquela conversa. Sem ferramenta, memória, documento nem serviço conectado.
- **O que dá trabalho.** Vira uma mensagem da pessoa, respondida como qualquer outra, com os mesmos limites e aprovações. O agente diz na chamada como terminou. A aprovação é só no cartão da conversa: dizer "aprovo" não aprova nada.
- **O que fica.** Cada fala, da pessoa e do agente, é uma mensagem da conversa, marcada com `spoken`. Ela não conta como não lida nem avisa ninguém. O áudio não é gravado.

Quem pede em nome da chamada é o serviço de voz, em `/voice-bridge`, com a credencial da instalação. Cada pedido traz a reunião e o agente, e o servidor confere no banco, na hora, se a reunião está aberta, se a pessoa está nela e se ainda pode falar com aquele agente. As regras ficam em `src/core/postgres/agent-voice.ts`, e a entrada, em `src/server/voice-bridge.ts`.

| Pedido | O que faz |
| --- | --- |
| `GET /voice-bridge/calls/<id>/context` | Diz quem é o agente, quem está na chamada e as últimas 20 mensagens da conversa |
| `POST /voice-bridge/events` | Recebe o que foi dito. A mesma fala duas vezes é uma mensagem só |
| `POST /voice-bridge/reply` | Devolve a resposta falada, aos pedaços. Fechar a conexão encerra a chamada ao modelo |
| `POST /voice-bridge/handoff` | Transforma o que a pessoa disse num pedido de trabalho |

## Na tela

- **Começar.** O botão no topo da conversa é **Ligar** na conversa entre duas pessoas e **Reunião** no canal. Ele abre uma prévia, onde a pessoa se vê, vê se o microfone a escuta, escolhe os aparelhos e decide como entra. Na primeira vez a câmera vem desligada. Nas seguintes vale a última escolha, guardada no navegador. Quem não tem microfone, ou não deu permissão, lê o motivo e entra mesmo assim.
- **Ser chamado.** A janela "está ligando para você" aparece sobre qualquer tela do PopOS, com som. Com a página fora de vista, aparece também o aviso do sistema, se a pessoa o permitiu. Quem atende entra com o microfone ligado e a câmera desligada, seja qual for a última escolha. Com o PopOS fechado, ninguém é avisado na hora: fica a chamada perdida.
- **Entrar no canal.** Um cartão no topo da conversa diz que há uma reunião e quem está nela.
- **Durante.** A reunião fica sobre a página, com as mensagens embaixo, e continua quando a pessoa vai para outra tela. Dá para ampliar. Vale também com a primeira configuração aberta: os controles ficam sobre ela, e a janela de quem liga aparece.
- **Compartilhar a tela.** O botão fica ao lado da câmera, onde o navegador sabe fazer isso, o que deixa de fora o do celular. A pessoa escolhe a tela ou a janela a cada vez, e o som do computador não vai junto. A tela de outra pessoa ocupa o lugar principal, com as pessoas em quadros pequenos embaixo e um ícone em quem compartilha. Se houver mais de uma, aparece a de quem começou por último. Quem compartilha não vê a própria tela, só o aviso com **Parar**. Parar pelo navegador ou pelo sistema, ou fechar a janela, dá no mesmo. No macOS, ocultar o aplicativo (Command+H) também para, porque o aviso sumiria; minimizar a janela não. No aplicativo para macOS há uma exceção: se a janela fecha e o programa dela continua aberto, o sistema não avisa, e os outros ficam com a última imagem até a pessoa parar. Se o programa fecha, a tela para. Depois de a página recarregar, a tela não volta sozinha.
- **Quem não é ouvido.** Quem está na reunião e ainda não chegou à mídia aparece como **Conectando…** e, depois de 10 segundos, como **Sem conexão**. Quem está com o microfone ligado, mas de quem não chega nada há uns 6 segundos, aparece como **Sem som**. Um microfone ligado manda alguma coisa mesmo em silêncio, então quem só está calado não recebe esse aviso. Quando a conexão da própria página para, nem os sinais dela chegam, e a página não diz isso de ninguém, nem de quem entra ou liga o microfone nesse meio-tempo. O aviso **Reconectando…** só aparece quando o cliente do LiveKit percebe a queda: de 16 a 18 segundos no Chromium, e mais de 20 no Firefox, nos testes com o LiveKit congelado.
- **Com um agente.** O **Ligar** aparece na conversa com ele quando o servidor tem a voz dos agentes configurada e há um serviço de IA. A prévia diz quem transcreve a voz, quem lê as respostas e o que fica guardado. Não há câmera, e a escolha dela para as reuniões não muda. Durante a chamada, o agente aparece como **Ouvindo**, **Pensando**, **Falando** ou **Trabalhando no pedido**. Com o microfone da pessoa desligado, a página diz isso em vez de **Ouvindo**. Sem ele na sala por 10 segundos, diz que **O agente não está na chamada**. Se o serviço de voz cai de repente, isso leva uns 30 segundos: o LiveKit espera 20 para dar o agente como fora da sala. Na conversa, um telefone junto da mensagem marca o que foi dito em voz alta.
- **Desligar o microfone.** Ninguém mais ouve a pessoa na hora, mas o aparelho continua mostrando o microfone em uso até ela sair, e a página diz isso na primeira vez. Soltá-lo cortaria as primeiras palavras de cada vez que ela volta a falar e faria um fone sem fio mudar de som. A câmera desligada é solta.
- **Aparelho que para sozinho.** Se o microfone ou a câmera é desconectado, ou perde a permissão, o LiveKit tenta outro. Sem outro, a página o desliga e diz o motivo.
- **Quem fala, entra e sai.** Quem fala tem um contorno e um ícone de som. O leitor de tela ouve quem entrou e quem saiu.
- **Teclado.** Ao entrar, o foco vai para a reunião. Ao sair com o foco nela, vai para a página.
- **Tela do celular.** Ela não apaga sozinha durante a reunião, onde o navegador permite.
- **Outra aba ou aparelho.** Entrar por um segundo lugar tira a pessoa do primeiro, que avisa e oferece **Entrar por aqui**. Ele não volta sozinho.
- **Depois de uma queda.** Se a conexão cai, a página tenta voltar e, se não consegue, oferece **Entrar de novo**. Se a página recarrega, como acontece quando o servidor reinicia, ela volta para a reunião com a câmera e o microfone como estavam, a não ser que a pessoa já tenha ido para outra aba ou aparelho.

No aplicativo para computador, a primeira vez que alguém liga a câmera em um servidor, o aplicativo pergunta se deixa aquele servidor usá-la ([Isolation](desktop-client.md#isolation)). No macOS o sistema também pergunta, uma vez para o aplicativo. Um aplicativo de antes disso só tem microfone, e a prévia diz para atualizá-lo ou abrir o servidor no navegador. A tela também precisa de um aplicativo que saiba compartilhá-la: num mais antigo, o botão não aparece. No macOS, compartilhar exige permitir o aplicativo em gravação de tela, nos ajustes do sistema, e abri-lo de novo. Fora de HTTPS o navegador não dá nenhum dos dois.

O estado da reunião em que a página está fica em `src/renderer/src/call-room.ts`, e só `call-media.ts` usa o cliente do LiveKit, baixado quando a pessoa entra pela primeira vez.

## Duas pessoas ao mesmo tempo

Se duas pessoas iniciam juntas, só uma reunião é criada, e as duas ficam nela. Quem inicia onde já existe uma entra nessa.

Cada pessoa participa de um lugar por vez. `startCall` e `joinCall` devolvem em `entry` a identificação daquela entrada. Entrar de novo, em outro aparelho ou em outra aba, cria uma nova e toma o lugar da anterior. A página anterior perde a conexão, não volta e não consegue tirar a nova.

## A porta da mídia

O navegador se conecta a `/calls/<id da reunião>/<entry>`, no endereço da própria página. O cliente do LiveKit acrescenta `/rtc/v1`. A cada conexão e reconexão, o servidor confere a origem, a chave da pessoa, o aparelho, a entrada e a conversa. Depois pede ao serviço de voz uma credencial de um minuto e liga as duas pontas. O que o navegador manda como credencial é descartado, então uma antiga ou renovada pelo LiveKit não abre nada. Dos outros parâmetros, só passa `join_request`, com o que o cliente sabe fazer.

O nome mostrado de cada pessoa vem da identidade (`u:<id>`), procurada na lista de pessoas do PopOS. O nome e os metadados que o LiveKit informa não servem para isso.

## Quem perde o acesso

O servidor pergunta ao banco quem pode ficar logo depois de cada mudança de acesso, a cada 5 segundos e quando inicia. Fica quem ainda lê a conversa, pode escrever nela e está com um aparelho conectado à conta. Isso cobre tirar do canal, sair dele, mudar equipe, suspender, remover, desconectar o aparelho, tirar a permissão de escrever e apagar o canal. Um canal é guardado quando a última pessoa sai dele, e nesse caso a reunião acaba em até 5 segundos. Quem ainda lê a conversa por outra equipe continua.

Quem não pode ficar sai nesta ordem:

1. Sai da reunião no banco. A partir daí a porta recusa a pessoa.
2. A conexão dela cai.
3. O serviço de voz a tira da sala, e o servidor confere na lista da sala que ela saiu.

Se isso não se confirma em cerca de 5 segundos, a reunião acaba para todos.

O servidor também compara a sala com a reunião a cada 5 segundos e quando inicia. Quem está na sala e não está na reunião é tirado. É assim que ele encontra quem estava saindo quando o servidor parou. Se a sala sumiu, a reunião acaba.

Quem fica 20 segundos sem conexão, porque fechou a página ou perdeu a rede, sai da reunião. O prazo recomeça a cada entrada. Sem ele, uma reunião de canal não acabaria.

## O que cada página recebe

A abertura traz em `calls` as reuniões em andamento nas conversas que a pessoa lê. Quem é posto num canal com uma reunião em andamento recebe o `call` dela junto com o canal. Depois, cada mudança chega como `call`, com a reunião inteira como está agora, e o fim chega como `call_ended`, com o motivo: `over`, `declined` ou `missed`. Nenhum dos dois diz com que aparelho cada um está. `ringsUntil` é uma hora do relógio do servidor. A página não deve compará-la com o próprio relógio para decidir que a chamada acabou: quem decide é o servidor, e o fim chega como `call_ended`.

As páginas usam `startCall`, `joinCall`, `leaveCall` e `declineCall`. `joinCall` só entra na reunião pedida: se ela acabou, não começa outra.

## Quando a mídia falha

A sala de mídia é aberta e fechada fora da transação da conversa, para que um serviço lento ou parado não segure as mensagens.

- **A sala não abre.** Quem iniciou lê que a reunião não começou e que as mensagens continuam funcionando. Ninguém mais fica sabendo.
- **O serviço de voz para no meio.** As mensagens continuam. Quem perde o acesso nessa hora tem a conexão cortada, e a reunião acaba para todos, porque a saída não se confirma. O aplicativo para de receber áudio e vídeo em menos de um segundo. Um cliente adulterado pode continuar recebendo até o serviço voltar.
- **A sala não fecha.** A reunião acaba para as pessoas, e o servidor tenta fechar a sala de novo a cada 5 segundos, também depois de reiniciar. Até confirmar, a conversa não abre outra.
- **As reuniões são desligadas.** Um servidor que inicia sem as variáveis de reunião encerra as que estavam em andamento. As salas são fechadas quando elas forem ligadas de novo.

Depois que a sala abre, o servidor confere o acesso de novo antes de avisar alguém. Quem saiu do canal nesse meio-tempo não inicia nada.

## No banco

As migrações `0082_calls.sql` e `0087_call_entries.sql` criam `calls`, com as reuniões em andamento e as que ainda têm sala por fechar, e `call_people`, com quem está em cada uma, por qual entrada, ou está sendo chamado. A `0098_agent_voice.sql` cria `spoken_lines`, que diz quais mensagens foram faladas, e `call_asks`, com os pedidos de trabalho feitos numa chamada que ainda não terminaram. Quando a sala fecha, a linha sai: não fica histórico de quem participou. Só a chamada perdida fica, como mensagem.

Apagar um canal acaba com a reunião dele, e a linha espera a sala fechar. Uma cópia restaurada volta sem ninguém nas reuniões, e as salas que ainda existirem são fechadas quando o servidor inicia.

**Não ligue uma cópia de teste ao serviço de voz da original.** As duas têm a mesma identificação, e a cópia fecharia as salas em uso. Deixe as variáveis de reunião vazias na cópia.

## Testes

```sh
npx vitest run test/call-door.test.ts test/voice-bridge.test.ts test/voice-config.test.ts test/calls-ui.test.tsx test/ring-tone.test.ts
npm run build
POSTGRES_PROOF=1 npx vitest run test/postgres-calls.test.ts test/postgres-agent-voice.test.ts test/postgres-web-calls.test.ts test/postgres-web-calls-ui.test.ts
```

`test/postgres-web-calls.test.ts` usa o LiveKit de verdade e dois navegadores com câmera e microfone falsos. O serviço de voz é um substituto com o mesmo contrato HTTP, porque o repositório dele é privado. Com `AGENTES_VOICE_DIR` apontando para uma cópia dele com as dependências instaladas, o teste usa o verdadeiro.

`test/postgres-web-calls-ui.test.ts` usa as telas do servidor construído, com duas pessoas, uma delas numa largura de celular. `CALLS_SHOTS` recebe uma pasta para guardar as imagens de cada passo.
