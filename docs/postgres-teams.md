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
- Ao pôr alguém na equipe, o gestor distribui o que um administrador já concedeu a ela. Ele não escolhe os recursos.
- Só o dono move administradores e pessoas com permissão sensível, como na seleção direta. O dono não entra em equipes.
- Ninguém se põe numa equipe. Um membro que pudesse fazer isso aumentaria o próprio acesso.
- O gestor pode sair da própria equipe. Isso só reduz o acesso dele. Para voltar, precisa de um administrador.
- Tornar alguém gestor também põe a pessoa na equipe. Tirar a marca a mantém como participante.
- Quem é removido ou sai da empresa sai de todas as equipes. Se entrar de novo por convite, começa sem nenhuma.
- Uma promoção a administrador suspende o vínculo e a marca de gestor, como suspende a seleção. Eles voltam a valer se a pessoa voltar a ser membro.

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

Cada mudança vale por inteiro ou não vale. Uma pessoa ou um recurso inválido cancela o pedido. O nome tem até 60 caracteres e é único sem distinguir maiúsculas. Uma instalação aceita até 100 equipes.

Não há um tipo novo de evento. As páginas já releem pessoas e acesso quando chega `people`. A tela de equipes, na próxima entrega, deve reler `teams` nesse mesmo evento.

O registro de atividade ganha `team.created`, `team.renamed`, `team.deleted`, `team.people`, `team.managers` e `team.grants`. Cada linha guarda ids de pessoas. As concessões entram só como quantidades. O nome da equipe e os ids dos recursos ficam fora.

## Persistência

A migração `0053_teams.sql` só acrescenta: as tabelas `teams`, `team_people`, `team_agents` e `team_channels`, e a função `effective_access`. A [decisão sobre a fonte única](adr/0008-acesso-efetivo-das-equipes.md) explica por que `people.access` guarda apenas a seleção direta. As mudanças usam a trava exclusiva de administração, a mesma da seleção.

### Restauração de uma cópia

**Uma cópia antiga traz de volta vínculos e concessões retirados depois dela.** É o que já acontece com a [seleção individual](postgres-member-access.md#persistência-e-verificação) e o papel base. O [registro externo de revogações](postgres-restore.md) cobre a saída de canais fechados e a exclusão de conversas e agentes. Ele não registra saídas de equipe nem concessões retiradas. Antes de emitir novas chaves na instalação restaurada, um administrador precisa conferir as equipes, seus gestores e suas concessões.

O [PR #108](https://github.com/hdoria/popos/pull/108), ainda aberto nesta data, guarda ao lado de cada cópia uma lista de quem pode o quê e, na restauração, corta o que a lista mais nova não tem. Isso passa a cobrir a seleção individual, mas não as equipes. Quem entrar por último na `main` precisa incluir as equipes nessa lista: os vínculos, a marca de gestor e as concessões. O teste daquele PR que confere todas as tabelas falha até alguém classificar as quatro novas.

## Custo

Medido em 22/12/2026 num Apple M5 Max com Node.js 26.14 e PostgreSQL 18.7 em Docker. O projeto pede Node.js 24.

**Abertura do chat.** `node scripts/postgres-opening.mjs 40 10 100 1000`, alternando esta versão com a anterior, sem nenhuma equipe criada. Mediana em ms das duas rodadas feitas sem outra carga na máquina. Em outras duas, com a máquina ocupada, as medianas das duas versões oscilaram de 12 a 59 ms.

| Conversas | Pessoa | Antes | Depois |
|---:|---|---:|---:|
| 100 | dono | 9,50 e 9,31 | 9,73 e 9,27 |
| 100 | administrador | 9,15 e 9,02 | 9,44 e 9,03 |
| 100 | membro | 9,55 e 9,42 | 9,91 e 9,38 |
| 1.000 | dono | 33,02 e 33,51 | 34,11 e 33,27 |
| 1.000 | administrador | 33,28 e 33,66 | 34,26 e 33,79 |
| 1.000 | membro | 33,88 e 33,52 | 34,64 e 33,77 |

O número de consultas não mudou. A diferença fica dentro da variação entre rodadas.

**Com equipes em uso.** Tempo para ler o acesso efetivo de todas as pessoas, uma leitura que a abertura e o envio de cada mensagem fazem.

| Pessoas com seleção | Equipes por pessoa | Cada equipe concede | Mediana |
|---:|---:|---|---:|
| 30 | 2 | 4 agentes e 10 canais | 2,3 ms |
| 200 | 3 | 10 agentes e 50 canais | 32 ms |

No segundo caso, ler só a coluna leva 0,9 ms. O tempo vai para montar cerca de 36 mil ids. Se uma instalação chegar perto desse tamanho, o próximo passo é ler no envio só o acesso ao canal da mensagem.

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
