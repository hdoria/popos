# Navegadores dos agentes, no PostgreSQL

Cada agente pode ter navegadores próprios, chamados de **sessões**. Esta página descreve as regras de quem prepara, usa e assume cada um. O motivo das escolhas está no [ADR 0017](adr/0017-navegador-dos-agentes.md).

**Ainda não há tela nem ferramenta do agente que use isto.** As duas dependem da ligação com a caixa que roda o Chrome. Até lá, as tabelas ficam vazias e nada muda para ninguém.

## Preparar

O dono e os administradores criam, mudam e removem sessões. Cada uma tem:

- **um agente**, que não muda depois;
- **um nome**, único entre as sessões daquele agente;
- **de 1 a 20 sites**, onde o agente pode entrar e enviar. `example.com` vale também para `conta.example.com`. Endereço IP, porta, nome sem ponto e terminações de muitos donos, como `com.br`, são recusados;
- **quem pode usar**: pessoas, equipes ou os dois.

Um agente tem até 10 sessões. Os logins de uma não aparecem em outra.

Mudar os sites tira a sessão de quem a estiver usando e aumenta o turno, porque o navegador aberto segue a lista antiga.

Os logins ficam com o executor, nunca no banco. Remover a sessão ainda não os apaga: isso entra com a ligação da caixa, antes de existir algum login guardado.

## Usar

Só usa quem está na lista ou numa equipe da lista. **Ser dono ou administrador não basta**: quem quiser usar põe o próprio nome, e o histórico da equipe mostra que foi a própria pessoa.

**Quem cuida de uma equipe da lista também decide quem usa**, porque põe pessoas nela. Para um navegador com login delicado, liste pessoas, não equipes.

A pessoa também precisa poder chamar o agente na conversa direta com ele. Quem não pode usar recebe a mesma resposta de quando a sessão não existe.

## Quem está com o navegador

| Está com | O que cada um pode |
| --- | --- |
| Ninguém | O agente começa, ou a pessoa assume |
| O agente, trabalhando para uma pessoa | Essa pessoa assiste e pode assumir. As outras veem só que está ocupado |
| A pessoa | Só ela vê e mexe. O agente espera |

Cada troca aumenta o número do **turno**. Um pedido de um turno que passou é recusado. Ficar livre também é uma troca, mesmo quando o tempo acaba sem ninguém avisar: só quem recebe da mão do outro fica com o turno logo depois.

O tempo de cada um acaba sozinho:

- **Pessoa: 2 minutos** sem a tela dela pedir imagem.
- **Agente: 12 minutos** sem um passo novo. É o tempo que um envio pode esperar aprovação, com folga. Assistir não prolonga.

## Quando para

O servidor confere tudo de novo antes de cada passo do agente, cada tecla da pessoa e cada imagem. Para na mesma hora quem sai da lista ou da equipe, é suspenso ou removido, deixa de ver o agente ou perde a permissão de chamá-lo. Também para tudo quando o agente é arquivado ou a sessão é removida.

Quem perde o direito de usar perde também o turno, na mesma transação. Ganhar o direito de volta não devolve o navegador: é preciso começar ou assumir de novo.

A pausa dos agentes tira o navegador do agente e o impede de começar. Quem assumiu segue com o navegador. Se devolver durante a pausa, ele passa pelo agente e fica com ninguém: o turno sobe dois, e quem vier depois recebe a página aberta de novo.

`sweep` libera o que passou do tempo e diz quais navegadores abertos não são mais de ninguém, cada um com o turno conferido. Quem chama fecha só o navegador que ainda está naquele turno ou antes dele. `start` libera todos e serve para quando o servidor liga. Nenhum dos dois é chamado ainda.

Quando uma mudança confirmada deixa sem ninguém um navegador que alguém tinha, ou remove uma sessão, o banco avisa no canal `browsers_freed` (`LISTEN`). Quem roda os navegadores escuta e chama `sweep` na hora, além de chamar de tempos em tempos, porque um aviso se perde quando a conexão cai.

**Aprovar um envio também exige conferir de novo.** O sim pode chegar minutos depois do pedido. O servidor chama `inTurn` para o turno do agente logo antes de soltar o envio, e não só quando o agente o pediu.

Uma [cópia restaurada](postgres-restore.md#agents-browsers) traz as sessões sem ninguém na lista.

## O histórico da equipe

Registra quem criou, mudou, removeu e assumiu, e quem mudou a lista de quem usa, com o nome da sessão e do agente. Nunca os sites, o que foi visitado ou o que foi digitado.

## As peças

- `src/shared/browser-sessions.ts`: os limites e o formato de um site.
- `src/core/browser-control.ts`: quem está com o navegador e o turno. Não conhece o banco.
- `src/core/postgres/browser-setups.ts`: preparar.
- `src/core/postgres/browser-sessions.ts`: usar, assumir, devolver e conferir.
- `src/core/postgres/browser-holds.ts`: quem pode usar agora, e tirar o navegador de quem o tem na pausa, na suspensão, na remoção da pessoa e em qualquer mudança de permissão, equipe ou agente.
- `src/runner/browser/`: o navegador em si, que não sabe quem é a pessoa.
