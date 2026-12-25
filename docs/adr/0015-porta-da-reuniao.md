# A porta da reunião é o PopOS

**Decisão de 24/12/2026.** O navegador nunca fala com o LiveKit sem passar pelo PopOS. A conexão de sinalização chega ao servidor do PopOS, no mesmo endereço da página, e ele confere a pessoa, o aparelho e a conversa no banco a cada conexão e reconexão. Só o áudio e o vídeo vão direto ao LiveKit. O serviço de voz (`agentes-voice`) continua sendo o único que controla o LiveKit, como diz a [decisão sobre o acesso às reuniões](0004-acesso-as-reunioes.md).

As regras de iniciar, entrar, sair e recusar estão em [Reuniões](../postgres-calls.md). A instalação está em [The media of calls in one command](../calls-host.md).

## Por que não basta tirar a pessoa da sala

Medimos no LiveKit 1.14.1, com áudio de verdade:

- Tirar a pessoa pela API para o áudio em milissegundos, mas ela volta com a credencial que já tinha, ou com uma renovada antes da remoção.
- A revogação de credenciais do LiveKit (`token_revocation`) vem desligada. Sem Redis, ela fica só na memória e some quando o LiveKit reinicia, junto com as salas. Ela também deixa passar as credenciais emitidas no minuto anterior, a não ser que quem remove diga a partir de quando (`revoke_token_ts`).
- Fechar só a sinalização para o áudio de um cliente comum em cerca de 0,3 segundo, mas a pessoa continua na sala.

Nenhuma das três resolve sozinha. O corte fecha a porta, tira a pessoa da sala e confirma que ela saiu.

## Como funciona

1. A credencial que o navegador manda não vale nada. Em cada conexão, o servidor pede ao serviço de voz uma credencial nova, de um minuto, e a entrega ao LiveKit no lugar da outra. O cookie da pessoa não segue adiante. Dos parâmetros da conexão, só passa o que o cliente do LiveKit usa para dizer o que sabe fazer (`join_request`): em versões antigas do LiveKit, outro (`publish`) mudava a identidade da pessoa, e ela não seria encontrada na hora de tirar. A versão mínima é a 1.14.1, a que foi testada.
2. Cada pessoa ocupa um lugar por reunião. Entrar com outro aparelho ou outra aba tira o anterior, que não volta sozinho.
3. Quando alguém perde o acesso, o servidor calcula de novo quem pode ficar. Quem ainda lê a conversa por outra equipe continua.
4. Se a saída não se confirma em poucos segundos, a reunião acaba para todos. Se nem isso se confirma, o servidor derruba todas as conexões de sinalização e tenta de novo até confirmar, também depois de reiniciar. Enquanto isso, a conversa não abre outra reunião.

A porta do LiveKit que recebe a sinalização e os comandos fica numa rede privada, junto do serviço de voz. Só as portas de mídia são públicas.

A revogação do LiveKit entra na instalação como segunda barreira, com `revoke_token_ts` e a hora da retirada. Uma credencial emitida no mesmo segundo continua valendo, então a ordem importa: o servidor para de emitir para a pessoa e fecha as conexões dela antes de pedir a retirada, e só volta a emitir depois que ela saiu. A credencial que o servidor pede nunca chega ao navegador. A que o LiveKit renova para quem está dentro chega, mas não serve pela porta do PopOS, que não aceita credencial vinda do navegador: só serviria a quem alcançasse o LiveKit direto, e por isso a sinalização fica na rede privada. A porta não depende da revogação.

## Sem Redis

**Decisão de 25/12/2026.** A primeira versão deste documento previa Redis, para a revogação sobreviver a um reinício do LiveKit. Com um LiveKit só, ele atrapalha. Matamos o processo do LiveKit 1.14.1 com uma pessoa na sala, e ele voltou em seguida:

|  | Com Redis | Sem Redis |
| --- | --- | --- |
| A sala, depois da volta | Continua lá, com a pessoa dentro sem estar, por mais de um minuto, até o fim do teste | Não existe mais |
| Tirar a pessoa ou apagar a sala | Responde 503 | Não há o que tirar |
| A credencial antiga |  | Recusada: a sala não existe e não é criada de novo |

Sem Redis, o PopOS percebe que a sala sumiu e encerra a reunião. A lista de revogações some junto, mas as salas a que ela servia também, e `room.auto_create: false` impede que uma credencial as reabra. `test/calls-host-docker.test.ts` repete a queda e confere que a sala volta vazia. Se um dia houver mais de um LiveKit para a mesma empresa, Redis passa a ser necessário e esta decisão precisa ser revista.

## Redes que bloqueiam UDP

O áudio e o vídeo usam UDP. Onde ele é bloqueado, o navegador tenta a porta TCP de mídia do LiveKit. Algumas redes de empresa só deixam sair TLS pela porta 443. Para elas, a instalação pode ligar o TURN com TLS do próprio LiveKit (`--turn-domain`), que pede um nome, um certificado e a porta 443 da máquina de mídia. Falta testar numa rede assim.

**Decisão de 25/12/2026.** A porta 443 só abre quando a instalação recebe um nome, e não vira outro caminho para dentro:

- O LiveKit só dá credencial de TURN a quem já entrou pela porta do PopOS, e ela abre um relay por 5 minutos.
- O relay só alcança a porta de mídia do próprio LiveKit. Ele recusa todos os outros endereços, privados ou públicos, e as outras portas da máquina. `test/calls-turn-docker.test.ts` pede cada um deles.
- Quem tira o TLS é o Traefik, e não o LiveKit, que só lê o certificado quando inicia: renovar exigiria reiniciar e acabar com as reuniões. O Traefik também prova o nome à autoridade pela própria 443, então a porta 80 continua fechada.

## Consequências

- Se o serviço de voz estiver fora do ar na hora do corte, quem usa o aplicativo normal para de ouvir quando a sinalização cai. Um cliente adulterado pode continuar ouvindo até o serviço voltar.
- A sinalização de todas as reuniões passa pelo processo do PopOS. Áudio e vídeo não passam.
- Uma falha da mídia não afeta o chat. As salas são abertas e fechadas fora das transações das conversas.
- O PopOS e o serviço de voz são programas separados que conversam por HTTP. Nenhum código passa de um para o outro.

## O que foi descartado

- **O navegador falar direto com o LiveKit, com credenciais curtas.** Quem saiu volta enquanto a credencial vale, e o LiveKit renova a de quem está dentro.
- **O LiveKit avisar o PopOS por webhook.** Seria mais uma porta de entrada, e um aviso perdido deixaria alguém ouvindo.
- **O servidor do PopOS controlar o LiveKit sem o serviço de voz.** Repetiria aqui o que ele já faz, e os agentes que vierem a participar de reuniões precisam dele de qualquer modo.
