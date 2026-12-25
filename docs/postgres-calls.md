# Reuniões no PostgreSQL

Uma reunião de áudio ou vídeo acontece dentro de uma conversa, e quem lê a conversa pode entrar. Só há uma por conversa.

**Nenhuma tela mostra reuniões ainda.** O servidor já faz tudo o que está aqui quando recebe [as variáveis de reunião](server.md#calls). Faltam as telas e a instalação.

As regras ficam em `src/core/postgres/calls.ts`, e `src/server/postgres-calls.ts` as liga às páginas. A porta da mídia é `src/server/call-door.ts`, e o serviço de voz é chamado por `src/server/voice-service.ts`. O [ADR 0015](adr/0015-porta-da-reuniao.md) explica por que é assim.

## Quem pode

| Ação | O que a pessoa precisa ter |
| --- | --- |
| Iniciar ou entrar | Ler a conversa e poder enviar mensagens nela |
| Sair | Estar na reunião por esta página |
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

As migrações `0082_calls.sql` e `0087_call_entries.sql` criam `calls`, com as reuniões em andamento e as que ainda têm sala por fechar, e `call_people`, com quem está em cada uma, por qual entrada, ou está sendo chamado. Quando a sala fecha, a linha sai: não fica histórico de quem participou. Só a chamada perdida fica, como mensagem.

Apagar um canal acaba com a reunião dele, e a linha espera a sala fechar. Uma cópia restaurada volta sem ninguém nas reuniões, e as salas que ainda existirem são fechadas quando o servidor inicia.

**Não ligue uma cópia de teste ao serviço de voz da original.** As duas têm a mesma identificação, e a cópia fecharia as salas em uso. Deixe as variáveis de reunião vazias na cópia.

## Testes

```sh
npx vitest run test/call-door.test.ts test/voice-config.test.ts
npm run build
POSTGRES_PROOF=1 npx vitest run test/postgres-calls.test.ts test/postgres-web-calls.test.ts
```

`test/postgres-web-calls.test.ts` usa o LiveKit de verdade e dois navegadores com câmera e microfone falsos. O serviço de voz é um substituto com o mesmo contrato HTTP, porque o repositório dele é privado. Com `AGENTES_VOICE_DIR` apontando para uma cópia dele com as dependências instaladas, o teste usa o verdadeiro.
