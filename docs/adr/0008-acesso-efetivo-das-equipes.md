# Acesso efetivo das equipes

**Decisão de 22/12/2026.** A função SQL `effective_access(person, direct)` é a única fonte do que uma pessoa pode ver. Ela recebe a seleção guardada em `people.access` e soma o que as [equipes](../postgres-teams.md) da pessoa concedem naquele momento. `people.access` continua guardando só a seleção direta.

Mais de dez lugares leem o acesso: chat, abertura, busca, agentes, resumos, memória e documentos. Todos passam o resultado às mesmas regras de `src/shared/access.ts`. Ao trocar a coluna pela função em cada consulta, a regra continua num lugar só e nenhum leitor precisa conhecer equipes.

## O que foi descartado

- **Gravar o resultado em `people.access`.** A leitura ficaria igual à de hoje, mas a origem de cada acesso se perderia. Sair de uma equipe exigiria adivinhar o que era direto. Toda mudança de equipe, canal ou agente teria de recalcular cada pessoa.
- **Uma coluna calculada à parte.** Guarda a origem, mas cria uma segunda cópia que pode ficar velha. Um esquecimento ao fechar um canal manteria o acesso aberto.
- **Somar as equipes em TypeScript.** Cada leitor teria de lembrar de buscar as concessões. As consultas que leem a coluna direto ficariam de fora.
- **Uma visão SQL de pessoas.** Também resolveria. A função troca só a expressão lida, sem mudar as consultas que travam a linha da pessoa.

## Consequências

- `test/postgres-access-reads.test.ts` procura no código toda leitura de `people.access` fora da função. Ele falha se aparecer uma em arquivo não listado, ou uma a mais num arquivo listado. As exceções editam a seleção direta ou mostram a origem do acesso.
- O envio de mensagem usa `access_in(person, direct, conversation)`, que dá a mesma resposta para uma conversa só e para os agentes fixados nela, e nega todo o resto. As duas funções ficam na mesma migração, e `test/postgres-teams.test.ts` falha se discordarem.
- Quem está em `all`, é dono ou administrador, ou não tem equipe recebe o valor guardado sem alteração, salvo enquanto houver um [agente em teste](#agentes-em-teste-24122026). Uma instalação sem equipes se comporta como antes.
- O custo cresce com o número de pessoas com seleção que estão em equipes. A abertura e as mudanças de canal leem o acesso de todos. As [medidas](../postgres-teams.md#custo) mostram quando isso passa a pesar.

## Agentes em teste (24/12/2026)

A migração `0075_agent_testing.sql` usa a mesma função para esconder um [agente em teste](../postgres-agents.md#testing-before-the-team-sees-it) de quem não gerencia agentes. A soma das equipes passou a se chamar `access_with_teams`, e `effective_access` a chama. Para quem está em `all`, enquanto houver um agente em teste que a pessoa não vê, ela devolve `all` com a lista `hidden`. Quem tem uma seleção só recebe um agente em teste [se o importou](#agentes-importados-25122026), porque nenhuma outra concessão o aceita.

`manages_agents(person)` repete em SQL a regra de `permissionsFor`. `test/postgres-agent-testing.test.ts` falha se as duas discordarem. `access_in` não mudou: ela só responde sobre canais, e um agente em teste não fica em nenhum.

## Agentes importados (25/12/2026)

Quem gerencia agentes e tem uma seleção pode [importar agentes de um arquivo](../agent-transfer.md). Eles chegam em teste e, até aqui, ficavam fora da seleção: a pessoa não via, não abria nem liberava o que tinha acabado de trazer.

A importação passa a acrescentar os agentes à seleção de quem importou, na mesma transação, como já acontece com quem cria um canal. Assim, uma seleção pode guardar um agente em teste. Por isso a migração `0092_imported_agents.sql` troca `effective_access`: para quem tem uma seleção e não gerencia agentes, a resposta sai sem os agentes em teste. A seleção guardada não muda. O agente volta a aparecer com a permissão ou com a liberação.

Vale também para quem é administrador e tem uma seleção suspensa. Ela volta a valer se a pessoa voltar a ser membro, e sem isso a troca de papel tiraria dela o que importou. Enquanto é administradora, nada muda, porque ela já vê todos os agentes.

Um agente apagado em teste continua marcado como em teste e na seleção de quem o importou. As duas sobras são necessárias: a página recebe também os agentes apagados, para dar nome às conversas antigas. Sem a marca, o nome dele chegaria a quem nunca pôde vê-lo. Sem a concessão, quem o importou perderia a própria conversa com ele, que hoje continua enquanto a pessoa gerencia agentes.

Foi descartado apagar a concessão quando a pessoa perde `manage_agents`. A permissão pode sair por vários caminhos (papel retirado, papel editado, padrão dos membros), e cada um teria de lembrar disso. Ela também não voltaria com a permissão.

Continua valendo que ninguém escolhe um agente em teste para outra pessoa nem para uma equipe. Quem edita a seleção não o vê nela, e a edição o conserva, como faz com os agentes arquivados.
