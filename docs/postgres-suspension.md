# Suspensão e reativação de contas no PostgreSQL

Suspender uma conta tira todo o acesso da pessoa na hora e guarda o que é dela. Reativar devolve a conta com um link novo. Remover é outra coisa: tira a pessoa das equipes e dos papéis e não tem volta.

As regras ficam em `suspendPerson` e `reactivatePerson`, em `src/core/postgres/administration.ts`. O que para na hora fica em `src/core/postgres/person-suspension.ts`. A [decisão sobre a coluna `active`](adr/0009-conta-suspensa.md) explica por que a verificação fica num lugar só.

## Quem pode

Vale a mesma regra de remover alguém, lida no banco dentro da transação.

| Quem age | Em membros comuns | Em administradores e em membros com permissão sensível |
|---|---|---|
| Dono | sim | sim |
| Administradores | sim | não |
| Quem tem só `manage_members` | sim | não |

Ninguém suspende o dono nem a si mesmo. São sensíveis `manage_members` e `manage_roles`.

## O que acaba

| Caminho | O que acontece |
|---|---|
| Aparelhos e sessões | As chaves são apagadas. O hash fica em `revoked_keys`, e o navegador antigo diz que foi desconectado |
| Páginas abertas e eventos | As linhas de `/events` fecham depois do commit |
| Pedidos já autenticados | Recebem 401, também se a conta for reativada antes da resposta |
| Anexos e documentos por URL | Recebem 401, também se a leitura do arquivo já tinha começado |
| Links de pareamento pendentes | Não entram. Um link feito antes da reativação continua sem valer depois dela |
| `server.js pair` | Recusa e diz que a conta está suspensa |
| Convites que a pessoa criou | Os que ninguém usou são cancelados, como na remoção |
| Respostas de agentes em andamento | Canceladas. A chamada ao serviço de IA é interrompida e nada é gravado |
| Ações à espera de aprovação e perguntas de agentes | Expiram |
| Rotinas | Pausadas |
| Mensagem, busca, tarefa, documento, equipe e as outras operações | O núcleo recusa em cada operação, mesmo sem passar pela entrada |

Chaves MCP e push não existem no servidor PostgreSQL. Quando chegarem, precisam ler `people.active`.

O que já saiu do servidor não volta. Um arquivo que a pessoa baixou continua com ela.

## O que fica

Nome, papel básico, papéis personalizados, seleção direta, equipes, a marca de gestor, conversas, tarefas e rotinas. As mensagens antigas continuam com o nome.

A pessoa some das menções, das listas de equipe e de canal e da escolha de quem lê. Num canal fechado, ela continua na lista de quem lê e, se cuidava do canal, continua cuidando. Quem edita a lista não a vê e não a tira sem querer.

## Uma operação que começou antes

A suspensão usa a trava exclusiva de administração. Toda escrita da pessoa toma a mesma trava em modo compartilhado: ou termina antes da suspensão, ou começa depois e é recusada.

Parear um aparelho segura só a linha da pessoa. Por isso a suspensão começa mudando essa linha: ela espera o pareamento terminar e depois apaga a chave que ele gravou.

## Reativar

O acesso é o de agora. A pessoa volta com as equipes, os papéis e a seleção como estão naquele momento, não como estavam ao ser suspensa.

- A resposta traz um link que funciona uma vez e vale 24 horas. Ele aparece só para quem reativou.
- Quem tem o link entra como a pessoa. Envie só para ela.
- Se o link se perder, use `server.js pair` no servidor, ou suspenda e reative de novo.
- Nenhuma rotina volta sozinha. A tela diz isso.
- Convites, respostas e pedidos que pararam não voltam.
- O que foi dito enquanto a conta estava suspensa aparece nas conversas, mas não conta como não lido.

## RPC e tela

| Método | O que faz |
|---|---|
| `suspendPerson` | Suspende. Não devolve nada |
| `reactivatePerson` | Reativa e devolve o link novo |

`peopleAndRoles` traz `suspended`, a lista de contas suspensas, só para quem tem `manage_members` ou `manage_roles`. A abertura e o evento `people` trazem os nomes em `former`, sem dizer o motivo. Suspender ou reativar quem já está nessa situação responde `changed`.

A tela fica em Pessoas e papéis. A ação Suspender aparece na linha de quem pode ser suspenso, com uma confirmação que diz o que acaba e o que fica. As contas suspensas têm um cartão próprio com Reativar. No SQLite e em servidores anteriores, nada aparece.

O [histórico](postgres-team-history.md) registra `person.suspended` e `person.reactivated` com quem fez, a pessoa e a hora.

## Enquanto a conta está suspensa

- Papéis personalizados, seleção direta, nome e equipes da pessoa não podem ser editados: a resposta é a mesma de alguém que não existe. O papel básico pode, e remover também.
- Apagar uma equipe ou um papel, ou mudar o que eles dão, vale para ela também.
- Um canal fechado de que só ela cuidava espera por ela. Para passá-lo adiante, remova a pessoa.

## Restauração de uma cópia

[`npm run restore`](backup.md#who-gets-in-afterwards) suspende de novo quem foi suspenso depois da cópia, pela lista de quem pode fazer o quê. Quem estava suspenso na cópia e foi reativado depois continua suspenso, e o relatório diz o nome.

Uma lista feita antes desta versão não diz quem estava suspenso. O relatório então começa com `CHECK` e pede que um administrador confira. Ela nunca é lida como "ninguém suspenso".

## Voltar para uma imagem anterior

A migração `0054_account_suspension.sql` só acrescenta colunas. Uma imagem anterior não conhece a suspensão e volta a mostrar a pessoa nas listas. As chaves antigas continuam apagadas, mas alguém pode gerar um link novo para ela. Remova quem não pode voltar antes de trocar a imagem.

## Testes

```sh
npx vitest run test/postgres-active-reads.test.ts test/postgres-teams-ui.test.tsx test/pair.test.ts
npm run build
POSTGRES_PROOF=1 npx vitest run test/postgres-suspension.test.ts test/postgres-suspension-ui.test.ts test/postgres-standing.test.ts test/postgres-web-people.test.ts
```

O primeiro comando não precisa de banco. `test/postgres-active-reads.test.ts` falha quando uma consulta nova lê `removed_at` para decidir quem tem acesso. O último cobre cada caminho da tabela, as corridas, as permissões, a restauração com lista nova, lista antiga e banco antigo, e a tela no navegador.

`npm run build && node scripts/screens.mjs suspension` desenha as telas com um servidor de mentira.
