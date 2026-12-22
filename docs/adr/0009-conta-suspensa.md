# Conta suspensa

**Decisão de 22/12/2026.** A coluna gerada `people.active` diz se uma pessoa tem acesso: não foi removida nem está suspensa. Toda verificação de quem pode fazer algo lê essa coluna. A [suspensão](../postgres-suspension.md) só muda `people.suspended_at`, e o banco calcula o resto.

Antes, cerca de trinta consultas liam `removed_at IS NULL` para decidir quem entra, quem escreve, quem aparece numa lista e por quem um agente responde. Trocar a expressão em cada uma mantém a regra num lugar só. Uma nova razão para tirar o acesso muda a coluna, não as consultas.

## O que foi descartado

- **Negar em `effective_access`.** Ela é a fonte do que uma pessoa vê, e nulo ali quer dizer "vê tudo". A função não tem como responder "nada" sem mudar todos os leitores. Um escopo vazio também não bastaria, porque a pessoa manteria as conversas particulares e os canais fechados.
- **Remover e desfazer.** A remoção apaga papéis, equipes e dados particulares. Guardá-los à parte para devolver criaria uma segunda cópia, que ficaria velha quando a equipe mudasse.
- **Apagar só as chaves.** Fecha a entrada, mas deixa rotinas, respostas em andamento e links pendentes agindo pela pessoa.
- **Uma condição a mais em cada consulta.** Um esquecimento manteria o acesso aberto, e nada acusaria.
- **Desfazer a suspensão devolvendo as chaves antigas.** Um aparelho perdido, muitas vezes o motivo de suspender, voltaria a entrar.

## Consequências

- A migração 54 impede a volta a uma imagem anterior sem restaurar uma cópia.
- `test/postgres-active-reads.test.ts` procura no código toda leitura de `removed_at`. Ele falha se aparecer uma em arquivo não listado, ou uma a mais num arquivo listado. As exceções tratam de quem saiu, de nomes reservados e do que pertence à pessoa.
- `reactivated_at` guarda quando a conta voltou. Um link de pareamento só vale se foi feito depois disso.
- Quem reativa recebe um link que entra como a pessoa. Um administrador pode, assim, ler as conversas particulares e os canais fechados dela. Aceitamos isso porque não há e-mail nem outro canal para entregar o link direto à pessoa, e porque quem administra o servidor já pode gerar um link com `server.js pair`. A reativação fica no histórico com quem fez e quando, e o aparelho novo aparece na lista da pessoa. Só o dono e os administradores reativam: com `manage_members` apenas, suspender e reativar seria um jeito de tomar a conta de um colega.
- O link guarda quem o criou. Ele é recusado se, na hora de usar, essa pessoa não tiver acesso ou não puder mais reativar aquele alvo.
- Um trabalho pedido antes da suspensão não é gravado depois da reativação: quem grava compara `reactivated_at` com a hora do pedido.
- Quem perdeu o acesso aparece só pelo nome, e só para quem lê algo que ela deixou. Removidos e suspensos vêm iguais, para que um membro não descubra quem está suspenso.
- Quem age é lido entre as pessoas ativas. Sobre quem se age é lido à parte, para que reativar, remover e mudar o papel básico funcionem numa conta suspensa.
- O dono nunca fica suspenso, e uma pessoa removida nunca está também suspensa. O banco recusa os dois casos.
- A lista externa da cópia ganha `suspended` por pessoa. Uma lista sem o campo vira `noSuspended`, como `noTeams`, e o relatório da restauração manda conferir.
