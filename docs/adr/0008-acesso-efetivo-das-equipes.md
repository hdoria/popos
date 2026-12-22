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
- Quem está em `all`, é dono ou administrador, ou não tem equipe recebe o valor guardado sem alteração. Uma instalação sem equipes se comporta como antes.
- O custo cresce com o número de pessoas com seleção que estão em equipes. A abertura e as mudanças de canal leem o acesso de todos. As [medidas](../postgres-teams.md#custo) mostram quando isso passa a pesar.
