# Equipes de pessoas no PostgreSQL

Uma equipe tem nome, pessoas, gestores e uma lista do que concede: agentes e canais abertos. Ela existe para dar o mesmo acesso a um grupo sem editar cada pessoa. As equipes não têm relação com os setores, que agrupam agentes. Cada equipe também tem um [quadro](postgres-team-board.md), com colunas e cartões que só ela, o dono e os administradores veem.

As regras ficam em `src/shared/teams.ts` e `src/core/postgres/teams.ts`. As [telas](#telas) ficam em Pessoas e papéis.

## O que uma pessoa vê

O acesso efetivo de um membro é a [seleção direta](postgres-member-access.md) mais o que cada equipe dele concede. Uma equipe só acrescenta.

**Para agentes e canais, equipes só fazem diferença para membros com uma seleção (`picked`).** O [quadro da equipe](postgres-team-board.md) é de quem está nela, com ou sem seleção. O dono, os administradores e os membros em `all` já veem todos os canais abertos e agentes. Entrar numa equipe não reduz o acesso de ninguém. Para que as equipes definam o que um membro vê, ponha esse membro em `picked`, mesmo com a seleção vazia.

Exemplo: Vendas concede o agente de propostas e o canal geral. Operações concede o canal geral. Uma pessoa está nas duas. Ao sair de Vendas, ela perde o agente e mantém o canal.

- Uma equipe nunca abre um canal fechado, uma conversa entre duas pessoas ou uma conversa com agente. O pedido é recusado com a mesma resposta dada a um id que não existe.
- Se um canal concedido fecha ou é arquivado, ou se um agente é arquivado, a concessão deixa de contar na hora e some das listas. Ela volta a contar se o recurso voltar, como já acontece com a seleção direta.
- Um [agente em teste](postgres-agents.md#testing-before-the-team-sees-it) só pode ser concedido depois de liberado.
- Apagar o agente, o canal ou a equipe apaga as concessões.
- Um membro em `picked` continua sem poder convidar, mesmo que as equipes lhe deem tudo.

Sair de uma equipe, apagá-la ou retirar uma concessão tira só o que dependia dela. Vale o mesmo padrão de uma mudança de seleção. As páginas abertas de quem ganhou ou perdeu algo recarregam. As outras continuam abertas. Uma resposta em andamento é descartada se a pessoa perdeu o agente ou o canal, e uma ação aprovada depois disso não roda.

## Quem pode mudar o quê

| | Dono e administradores | Gestor da equipe | Quem tem `manage_members` |
|---|---|---|---|
| Criar, renomear e apagar equipes | sim | não | não |
| Escolher gestores e concessões | sim | não | não |
| Pôr e tirar pessoas | sim | só na própria equipe | não |
| Ver equipes e origens de acesso | todas | só as que gere | todas |

O servidor lê o autor no banco, dentro da transação, em cada pedido.

- O gestor é um membro com uma marca no vínculo com a equipe. A marca não dá nenhuma permissão geral.
- O gestor só move membros ativos comuns. Não mexe no dono, em administradores, em quem tem permissão sensível nem em outro gestor.
- O gestor que não tem `manage_agents` não põe na equipe quem tem. Essa pessoa passaria a administrar os agentes da equipe, inclusive as instruções que o gestor não vê. Tirar continua permitido.
- Ao pôr alguém na equipe, o gestor distribui o que um administrador já concedeu a ela. Ele não escolhe os recursos.
- Só o dono move administradores e pessoas com permissão sensível, como na seleção direta. O dono não entra em equipes.
- Ninguém se põe numa equipe. Um membro que pudesse fazer isso aumentaria o próprio acesso.
- O gestor pode sair da própria equipe. Isso só reduz o acesso dele. Para voltar, precisa de um administrador.
- Tornar alguém gestor também põe a pessoa na equipe. Tirar a marca a mantém como participante.
- Quem tem a [conta suspensa](postgres-suspension.md) some das listas e não pode ser posto numa equipe. O vínculo fica e volta a valer quando a conta é reativada.
- Quem é removido ou sai da empresa sai de todas as equipes. Se entrar de novo por convite, começa sem nenhuma.
- Uma promoção a administrador tira a marca de gestor, como tira os papéis personalizados. O vínculo com a equipe fica, sem efeito enquanto a pessoa for administradora, como a seleção. Se ela voltar a ser membro, volta a ver o que a equipe dá, e só gere a equipe se alguém a escolher de novo.

## Equipes no convite

Um convite de membro pode levar equipes. Quem aceita já entra nelas, na mesma transação que cria a pessoa: ou as duas coisas ficam gravadas, ou nenhuma.

- Quem convida escolhe entre as equipes em que pode pôr pessoas: todas, para o dono e os administradores, e as que gere, para um gestor com `invite_members`. A lista inteira vale ou o convite não é criado.
- A regra é conferida de novo quando o convite é usado. Uma equipe apagada nesse meio tempo, ou que quem convidou não gere mais, fica de fora, e a pessoa entra mesmo assim. Já um agente arquivado ou um canal fechado na [seleção direta](postgres-member-access.md#convites) impede a entrada.
- Ninguém entra como gestor por convite, e um convite de administrador não leva equipes.
- Gerar outro link mantém as equipes. Só pode fazer isso quem poderia pôr alguém em todas elas, e só essa pessoa lê os nomes delas na lista de convites pendentes.
- A página do convite não diz que há equipes. O histórico registra as equipes pedidas no convite e a entrada em cada uma, em nome de quem convidou, como se a pessoa tivesse sido posta na equipe à mão.

## Origem de cada acesso

`effectiveAccess(personId)` lista cada agente e canal aberto com todas as origens: `role` para dono e administradores, `all`, `direct` ou `team` com o id e o nome da equipe.

A própria pessoa lê o seu. O dono, os administradores e quem tem `manage_members` leem o de qualquer um. O gestor lê só o que as equipes que ele gere concedem à pessoa, sem aviso de que há outras origens. Os canais fechados, as conversas particulares de que a pessoa participa e os agentes em teste ficam de fora, inclusive na leitura feita por administradores.

## RPC

| Método | O que faz |
|---|---|
| `teams` | Lista as equipes que o autor pode ver, com `right`: `edit`, `people` ou `read` |
| `saveTeam` | Cria, ou renomeia quando recebe `id` e o nome lido em `wasName` |
| `deleteTeam` | Apaga a equipe |
| `setTeamPeople` | Põe e tira pessoas |
| `setTeamManagers` | Escolhe gestores |
| `setTeamGrants` | Muda agentes e canais concedidos |
| `effectiveAccess` | Mostra a origem de cada acesso |
| `invitePerson` | Com `teams`, o convite já põe a pessoa nessas equipes |
| `teamLosses` | Diz quem perderia o quê se a equipe deixasse de dar acesso, a algumas pessoas ou a alguns recursos. Só lê, e só para o dono e os administradores |

Cada mudança vale por inteiro ou não vale. Uma pessoa ou um recurso inválido cancela o pedido. O nome tem até 60 caracteres e é único sem distinguir maiúsculas. Uma instalação aceita até 100 equipes, e cada lista de um pedido, até 1.000 ids.

Não há um tipo novo de evento. As páginas releem pessoas, acesso e `teams` quando chega `people`. Esse evento também sai quando um agente é arquivado, restaurado, liberado ou apagado, quando um canal muda de participantes ou é apagado e quando um membro com seleção cria um canal ou importa agentes. Essas mudanças alteram o que as equipes dão ou o que cada pessoa vê. Nesse caso, ele só vai às páginas de quem lê equipes: o dono, os administradores, os gestores e quem tem `manage_members`. Na importação, vai também às páginas de quem importou. Na liberação, vai também às de quem tem seleção e vê o agente liberado.

Uma recusa de equipes ou de pessoas traz, além do texto, o código em `code`. A tela usa o código para saber qual limite explicar.

O registro de atividade ganha `team.created`, `team.renamed`, `team.deleted`, `team.people`, `team.managers` e `team.grants`. Cada linha guarda ids de pessoas. As concessões entram só como quantidades. O nome da equipe e os ids dos recursos ficam fora. Por isso o [histórico](postgres-team-history.md) diz que alguém mudou uma equipe, sem dizer qual.

## Telas

As equipes aparecem em Pessoas e papéis quando o servidor oferece `teams`. No SQLite e em servidores anteriores, nada aparece.

- **Dono e administradores** criam, renomeiam e apagam equipes. Também põem e tiram pessoas, escolhem gestores e marcam agentes e canais. Antes de tirar alguém, apagar a equipe ou salvar uma mudança que tira um agente ou canal, a tela diz quem perde o quê.
- **O gestor** põe e tira pessoas e pode sair da equipe. O que a equipe dá aparece só para leitura. A tela não sabe quem tem permissão sensível, porque o gestor não recebe essa informação. Nesse caso o servidor recusa e a tela explica o limite.
- **Quem tem `manage_members`** vê todas as equipes, só para leitura.

Quem já vê tudo aparece com esse aviso na lista da equipe e na hora de adicionar.

A tela pergunta ao servidor quem perde o quê (`teamLosses`) no momento da decisão. Se a leitura falha, ela diz que não conseguiu conferir e não abre a confirmação. Ao salvar o que a equipe dá, a confirmação só aparece quando alguém perde acesso de verdade. Acrescentar não pergunta nada. O gestor que sai lê a própria perda em `effectiveAccess`.

A tela envia só o que foi marcado e desmarcado. Se outro administrador muda a mesma equipe, a janela aberta mostra a lista nova e mantém as marcas ainda não salvas. Se a equipe é apagada, a janela fecha e avisa.

Se o servidor não responde, a janela continua aberta com a última lista lida, as marcas não salvas, o erro e um botão para tentar de novo. As mudanças ficam bloqueadas até uma leitura dar certo. Isso vale no navegador e no aplicativo. Se a conexão com o servidor cai de vez, a página recarrega quando ele volta e as marcas não salvas se perdem. O aviso diz isso.

O resumo do acesso, na lista de pessoas, abre a origem de cada agente e canal. Em Editar acesso, o que as equipes dão aparece abaixo da seleção direta. Salvar grava só a seleção.

A lista de pessoas usa `sees`, que a abertura e o evento `people` mandam só ao dono e aos administradores. Ele traz a seleção direta somada às equipes, sem os agentes em teste que a pessoa não vê, e só existe quando isso difere da seleção direta. `access` continua sendo a seleção direta. Os dois vêm da mesma consulta. O número de agentes na lista não conta os que estão em teste, nem para quem os importou, porque a origem do acesso também os deixa de fora. Os rostos de um canal aberto, na interface leve, também usam `sees`. Essa interface ainda não abre em servidores PostgreSQL.

## Persistência

A migração `0053_teams.sql` só acrescenta: as tabelas `teams`, `team_people`, `team_agents` e `team_channels`, e as funções `effective_access` e `access_in`. A [decisão sobre a fonte única](adr/0008-acesso-efetivo-das-equipes.md) explica por que `people.access` guarda apenas a seleção direta. As mudanças usam a trava exclusiva de administração, a mesma da seleção.

### Restauração de uma cópia

[`npm run restore`](backup.md#who-gets-in-afterwards) retira de novo o que mudou depois da cópia: quem saiu de uma equipe, quem deixou de ser gestor, o que ela deixou de conceder e as equipes apagadas. Ele usa a lista de quem pode fazer o quê, guardada com cada cópia do registro. Nunca põe ninguém numa equipe nem devolve uma concessão. O relatório diz o nome de cada equipe e de quem perdeu algo.

**Sem essa lista, ou com uma anterior à cópia, vínculos e concessões retirados depois dela voltam.** O [registro de revogações](postgres-restore.md) não os guarda. O relatório começa com `CHECK`, e um administrador precisa conferir as equipes antes de emitir novas chaves.

## Custo

Medido em 22/12/2026 num Apple M5 Max com Node.js 24.22.3 e PostgreSQL 18.7 em Docker.

**Abertura do chat sem equipes.** `node scripts/postgres-opening.mjs 40 10 100 1000`, três rodadas de cada versão, alternadas. Medianas em ms.

| Conversas | Pessoa | Antes | Depois |
|---:|---|---|---|
| 100 | dono | 9,65, 9,63 e 9,21 | 9,17, 9,39 e 9,54 |
| 100 | administrador | 9,09, 9,19 e 8,93 | 8,88, 9,18 e 9,43 |
| 100 | membro | 9,41, 9,60 e 9,31 | 9,29, 9,46 e 9,58 |
| 1.000 | dono | 40,75, 33,25 e 32,99 | 32,77, 32,90 e 32,94 |
| 1.000 | administrador | 39,93, 33,04 e 32,62 | 32,59, 33,08 e 32,66 |
| 1.000 | membro | 40,35, 33,87 e 33,16 | 33,52, 33,31 e 33,47 |

O número de consultas não mudou: 13 para o administrador e 14 para os outros. A diferença de tempo fica dentro da variação entre rodadas. A primeira rodada de antes, com 1.000 conversas, pegou a máquina ocupada.

**Abertura com o acesso vindo de equipes.** O mesmo membro em `picked`, com todos os canais abertos na seleção direta ou concedidos por duas equipes. Medianas de 90 aberturas, em duas rodadas.

| Conversas | Canais abertos | Seleção direta | Duas equipes |
|---:|---:|---|---|
| 100 | 48 | 9,91 e 9,94 ms | 9,58 e 10,05 ms |
| 1.000 | 498 | 33,60 e 35,81 ms | 33,73 e 35,90 ms |

**Leitura do acesso de todas as pessoas.** A abertura e as mudanças de canal fazem essa leitura. Medianas de 40 leituras, em duas rodadas.

| Pessoas com seleção | Equipes por pessoa | Cada equipe concede | Só a coluna | Com as equipes |
|---:|---:|---|---|---|
| 30 | 2 | 4 agentes e 10 canais | 0,3 ms | 2,0 e 1,9 ms |
| 200 | 3 | 10 agentes e 50 canais | 0,4 ms | 32,0 e 31,8 ms |

No segundo caso, o tempo vai para montar 36 mil ids.

**Envio de uma mensagem.** O envio só pergunta, sobre cada pessoa além do autor, se ela vê aquela conversa e quais dos agentes fixados nela. `access_in` responde isso sem montar o resto. Medianas de 60 envios com 200 pessoas em `picked`, 3 equipes por pessoa, 10 agentes e 50 canais por equipe, 4 agentes fixados no canal. Cada caso foi medido duas vezes, alternando as funções.

| Envio | Com `effective_access` para todos | Com `access_in` |
|---|---|---|
| Sem equipes | 6,1 e 6,4 ms | 8,4 e 8,5 ms |
| Num canal que só o dono lê | 35,7 e 36,2 ms | 15,3 e 14,5 ms |
| Num canal que os 200 leem | 41,9 e 46,4 ms | 19,3 e 23,1 ms |

Sem equipes, conferir os agentes fixados custa cerca de 2 ms a mais.

As três últimas tabelas vieram de testes temporários, que não estão no repositório.

## Testes

```sh
npx vitest run test/postgres-teams-rules.test.ts test/postgres-access-reads.test.ts test/teams-data.test.ts test/postgres-teams-ui.test.tsx test/postgres-member-access-ui.test.tsx
POSTGRES_PROOF=1 npx vitest run test/postgres-teams.test.ts test/postgres-invite-teams.test.ts
```

O primeiro comando não precisa de banco e cobre as regras e as telas. O segundo cobre o exemplo de Vendas e Operações em chat, abertura, busca, agentes, rotinas, documentos e aprovação de ações. Cobre também os limites do gestor, saída durante envio de mensagens, falha no meio de uma mudança, canal que fecha, quem perde o quê conferido contra a exclusão real, atualização de uma instalação existente, isolamento entre duas instalações e convites com equipes.

`npm run build && node scripts/screens.mjs teams` desenha as telas com um servidor de mentira. As imagens saem nos dois temas, numa janela estreita e com listas longas. Ver [as histórias de tela](screens-harness.md).
