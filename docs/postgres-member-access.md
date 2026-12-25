# Acesso individual de membros no PostgreSQL

O dono e os administradores escolhem os agentes e os canais abertos que cada membro pode usar. Só o dono altera o acesso de quem tem `manage_members` ou `manage_roles`. Ninguém edita o próprio acesso. Um [papel personalizado](postgres-administration.md) concede permissões de uso e gestão. A seleção individual determina onde elas valem. As [equipes](postgres-teams.md) somam agentes e canais à seleção.

## O que muda no chat

- `all` permite ver todos os canais abertos e agentes da equipe, inclusive os criados depois. Um [agente em teste](postgres-agents.md#testing-before-the-team-sees-it) só aparece para quem tem `manage_agents`, até ser liberado.
- `picked` permite ver os agentes e canais abertos selecionados. Uma seleção vazia é válida. Se a pessoa tiver permissão para criar canais, ela também vê os que criar. Se ela gerenciar agentes, também vê os que [importar de um arquivo](agent-transfer.md#importing), ainda em teste.
- A participação explícita continua valendo nos canais fechados e nas conversas entre duas pessoas. Alterar a seleção não adiciona nem remove participantes. Uma conversa com um agente exige que a pessoa seja dona da conversa e tenha acesso ao agente.
- Promover uma pessoa a administradora suspende a seleção. Se ela voltar a ser membro, a seleção volta a valer, com os canais que ela tiver criado e os agentes que tiver importado enquanto isso. Os outros canais abertos continuam fora dela. Os papéis personalizados são removidos em cada mudança de papel base.

## Edição

O servidor identifica o autor pela sessão. O RPC `setPersonAccess` recebe o id do membro, a seleção nova em `access` e a seleção editável que a tela leu em `wasAccess`. Cada seleção inclui `mode`, `agents`, `channels` e `sectors`. Use listas vazias em `all`. A lista de setores fica sempre vazia.

A gravação verifica a seleção inteira. Só aceita agentes ativos já liberados para a equipe e canais abertos da equipe visíveis ao autor. Um único id inválido cancela a alteração. Antes de gravar, o servidor compara o que a tela leu com as opções editáveis atuais. Se houver diferença, a tela deve recarregar os dados antes de tentar de novo.

Em uma edição de `picked` para `picked`, o servidor preserva as concessões anteriores de agentes arquivados, de canais que fecharam e de agentes que a própria pessoa importou e ainda estão em teste. Se o canal voltar a abrir ou o agente voltar à equipe, a concessão volta a valer. O agente importado não aparece na tela de edição até ser liberado. O histórico das conversas continua sujeito às [regras de leitura do chat](postgres-opening.md).

## Convites

O RPC `invitePerson` aceita a mesma seleção em `access` para convites de membro. Apenas o dono convida administradores. Um convite de administrador com seleção limitada é inválido. Omitir o campo em um novo convite mantém o comportamento anterior de acesso a todos os canais abertos e agentes. Para ampliar o acesso de um membro existente, é preciso enviar `all` explicitamente.

Quem recebe `invite_members` por um papel ou pelo padrão dos membros pode criar e renovar convites comuns de membro enquanto tiver acesso a tudo. Somente o dono e os administradores podem configurar uma seleção ou renovar um convite com seleção. Um membro com `picked` ainda pode listar e revogar convites de membro se tiver essa permissão.

A página do convite indica o modo de acesso e omite os identificadores dos recursos. A renovação conserva a seleção e verifica as permissões de quem renova. A página e a aceitação verificam de novo o autor atual do convite e cada recurso. Se um agente for arquivado ou um canal fechar, o convite fica inutilizável enquanto o recurso estiver indisponível. A tentativa de entrada não consome o código. Mesmo um convite que tenha escapado à revogação após a saída do autor fica inválido. Esse último caso difere do comportamento antigo em SQLite.

## Persistência e verificação

As colunas JSONB `people.access` e `invites.access` guardam a seleção. Para saber o que alguém vê, use a função `effective_access`, que soma as equipes e cuida dos agentes em teste de quem não gerencia agentes: tira da seleção os que a pessoa importou e, para quem está em `all`, lista em `hidden` os que ela não vê. Nenhuma página recebe essa lista. A tela de edição recebe e grava só a seleção direta. O valor SQL `NULL` representa `all`. Um objeto inválido ou o valor JSON `null` no convite impede a entrada.

A edição, a criação, a renovação e a aceitação usam a trava exclusiva de administração. Uma mudança que impede o autor de continuar emitindo um convite revoga o código pendente na mesma transação. O registro `person.access` guarda autor, membro, horário, modo e quantidades de agentes e canais da seleção visível. As contagens excluem concessões ocultas. Os ids dos recursos ficam fora do registro. Depois do commit, `reopenFor` indica ao servidor qual pessoa precisa recarregar o chat com a sessão atual.

Uma reinicialização preserva a seleção. Na [restauração de uma cópia](postgres-restore.md), a seleção e o papel base voltam aos valores da data da cópia. O registro externo cobre saídas de canais. Antes de emitir novas chaves na instalação restaurada, confira também as mudanças de acesso individual e de papel posteriores à cópia.

Para executar as regras locais e as provas de integração em instalações descartáveis com Docker, rode os comandos na raiz do projeto.

```sh
npx vitest run test/postgres-member-access.test.ts
POSTGRES_PROOF=1 npx vitest run test/postgres-member-access-proof.test.ts test/postgres-invites.test.ts test/postgres-administration.test.ts
```
