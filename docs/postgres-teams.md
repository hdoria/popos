# Equipes de pessoas no PostgreSQL

Uma equipe tem nome, pessoas, gestores e uma lista do que concede: agentes e canais abertos. Ela existe para dar o mesmo acesso a um grupo sem editar cada pessoa. As equipes não têm relação com os setores, que agrupam agentes.

Esta entrega cobre regras, armazenamento, aplicação do acesso e RPC. As telas ainda não existem. As regras ficam em `src/shared/teams.ts` e `src/core/postgres/teams.ts`.

## O que uma pessoa vê

O acesso efetivo de um membro é a [seleção direta](postgres-member-access.md) mais o que cada equipe dele concede. Uma equipe só acrescenta.

**Equipes só fazem diferença para membros com uma seleção (`picked`).** O dono, os administradores e os membros em `all` já veem todos os canais abertos e agentes. Entrar numa equipe não reduz o acesso de ninguém. Para que as equipes definam o que um membro vê, ponha esse membro em `picked`, mesmo com a seleção vazia.

Exemplo: Vendas concede o agente de propostas e o canal geral. Operações concede o canal geral. Uma pessoa está nas duas. Ao sair de Vendas, ela perde o agente e mantém o canal.

- Uma equipe nunca abre um canal fechado, uma conversa entre duas pessoas ou uma conversa com agente. O pedido é recusado com a mesma resposta dada a um id que não existe.
- Se um canal concedido fecha ou é arquivado, ou se um agente é arquivado, a concessão deixa de contar na hora e some das listas. Ela volta a contar se o recurso voltar, como já acontece com a seleção direta.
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
- Quem é removido ou sai da empresa sai de todas as equipes. Se entrar de novo por convite, começa sem nenhuma.
- Uma promoção a administrador tira a marca de gestor, como tira os papéis personalizados. O vínculo com a equipe fica, sem efeito enquanto a pessoa for administradora, como a seleção. Se ela voltar a ser membro, volta a ver o que a equipe dá, e só gere a equipe se alguém a escolher de novo.

## Origem de cada acesso

`effectiveAccess(personId)` lista cada agente e canal aberto com todas as origens: `role` para dono e administradores, `all`, `direct` ou `team` com o id e o nome da equipe.

A própria pessoa lê o seu. O dono, os administradores e quem tem `manage_members` leem o de qualquer um. O gestor lê só o que as equipes que ele gere concedem à pessoa, sem aviso de que há outras origens. Os canais fechados e as conversas particulares de que a pessoa participa ficam de fora, inclusive na leitura feita por administradores.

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

Cada mudança vale por inteiro ou não vale. Uma pessoa ou um recurso inválido cancela o pedido. O nome tem até 60 caracteres e é único sem distinguir maiúsculas. Uma instalação aceita até 100 equipes, e cada lista de um pedido, até 1.000 ids.

Não há um tipo novo de evento. As páginas já releem pessoas e acesso quando chega `people`. A tela de equipes, na próxima entrega, deve reler `teams` nesse mesmo evento.

O registro de atividade ganha `team.created`, `team.renamed`, `team.deleted`, `team.people`, `team.managers` e `team.grants`. Cada linha guarda ids de pessoas. As concessões entram só como quantidades. O nome da equipe e os ids dos recursos ficam fora.

## Persistência

A migração `0053_teams.sql` só acrescenta: as tabelas `teams`, `team_people`, `team_agents` e `team_channels`, e as funções `effective_access` e `access_in`. A [decisão sobre a fonte única](adr/0008-acesso-efetivo-das-equipes.md) explica por que `people.access` guarda apenas a seleção direta. As mudanças usam a trava exclusiva de administração, a mesma da seleção.

### Restauração de uma cópia

**Uma cópia antiga traz de volta vínculos e concessões retirados depois dela.** É o que já acontece com a [seleção individual](postgres-member-access.md#persistência-e-verificação) e o papel base. O [registro externo de revogações](postgres-restore.md) cobre a saída de canais fechados e a exclusão de conversas e agentes. Ele não registra saídas de equipe nem concessões retiradas. Antes de emitir novas chaves na instalação restaurada, um administrador precisa conferir as equipes, seus gestores e suas concessões.

O [PR #108](https://github.com/hdoria/popos/pull/108), ainda aberto nesta data, guarda ao lado de cada cópia uma lista de quem pode o quê e, na restauração, corta o que a lista mais nova não tem. Isso passa a cobrir a seleção individual, mas não as equipes. Quem entrar por último na `main` precisa incluir as equipes nessa lista: os vínculos, a marca de gestor e as concessões. O teste daquele PR que confere todas as tabelas falha até alguém classificar as quatro novas.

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

**Envio de uma mensagem.** O envio só pergunta, sobre cada pessoa além do autor, se ela vê aquela conversa. `access_in` responde isso sem montar o resto. Medianas de 60 envios com 200 pessoas em `picked`, 3 equipes por pessoa, 10 agentes e cerca de 50 canais por equipe.

| Envio | Com `effective_access` para todos | Com `access_in` |
|---|---|---|
| Sem equipes | 5,95 ms | 4,98 ms |
| Num canal que só o dono lê | 21,81 ms | 6,09 ms |
| Num canal que os 200 leem | 25,17 ms | 9,44 ms |

As três últimas tabelas vieram de testes temporários, que não estão no repositório.

## Testes

```sh
npx vitest run test/postgres-teams-rules.test.ts test/postgres-access-reads.test.ts
POSTGRES_PROOF=1 npx vitest run test/postgres-teams.test.ts
```

O primeiro comando não precisa de banco. O segundo cobre o exemplo de Vendas e Operações em chat, abertura, busca, agentes, rotinas, documentos e aprovação de ações. Cobre também os limites do gestor, saída durante envio de mensagens, falha no meio de uma mudança, canal que fecha, atualização de uma instalação existente e isolamento entre duas instalações.

## Ainda não existe

- A soma das equipes nas telas atuais. A lista de pessoas mostra ao administrador só a seleção direta de cada membro, porque o editor grava o que recebe. Os rostos de um canal aberto, na interface leve, também seguem a seleção direta. Para ver o total, use `effectiveAccess`.
- As telas de equipes e as frases próprias no histórico da equipe. Até lá, o histórico mostra o texto genérico de alteração.
- Convites que já põem a pessoa em equipes.
- Suspensão e reativação de contas.
