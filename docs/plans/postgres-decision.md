# Decisão sobre a migração para PostgreSQL

Recomendação técnica do dia 5 da prova de persistência, etapa 1 do [plano do piloto](enterprise-pilot.md#1-prova-de-persistência-em-5-dias-úteis), de 18/12/2026.

**Aguardando decisão do mantenedor.**

Os [resultados da prova](../postgres-results.md) incluem as condições, as versões e os links para os testes. Os prazos abaixo são estimativas.

## Recomendação

Testar a integração do servidor web com o PostgreSQL em instalações descartáveis. Manter o piloto com usuários reais bloqueado. Antes de começar as etapas 3 e 4, cumprir duas condições.

1. **Fluxo pelo servidor web.** Rodar convite, canal fechado, mensagens, leituras e revogação pelo servidor HTTP com eventos SSE e PostgreSQL, sem abrir o SQLite no modo servidor. Repetir ali os testes de isolamento entre instalações e canais.
2. **Recuperação de acesso.** Antes de reabrir uma instalação restaurada, reconciliar as revogações com um registro mantido fora da VPS e invalidar as sessões e chaves recuperadas.

Na etapa 2, implementar também os convites com acesso restrito e os de retorno de pessoas removidas. Comparar as permissões com as do SQLite antes de liberar o piloto. Se a integração web exigir reescrever as sessões e os eventos além do que `ChatSessions` já faz, reavaliar o Tucano antes de investir nos aplicativos.

## Critérios da decisão

| Critério | Situação | O que falta |
| --- | --- | --- |
| Fluxo completo no PostgreSQL | Atendido no processo de teste | Rodar pelo servidor web (condição 1) |
| Sem consulta por conversa na abertura | Atendido, com 8 comandos em 100 e 1.000 conversas | Medir aberturas simultâneas e pool frio |
| Recuperação comprovada | Atendido no ponto da cópia | Reaplicar as revogações posteriores à cópia e invalidar sessões e chaves recuperadas (condição 2). Incluir arquivos e cópia cifrada fora da VPS. |
| Paridade de acesso | Parcial. A prova recusa [convites com acesso restrito e de retorno de pessoas removidas](../../test/postgres-invites.test.ts#L217-L219). A comparação da abertura não incluiu pessoas com acesso restrito. | Implementar os dois tipos de convite no módulo 3 e comparar a abertura nos dois bancos. |
| Isolamento entre instalações e canais | Atendido nos testes | Repetir pelo servidor web (condição 1) |

## Ensaio adicional de restauração

Um teste automatizado com Vitest, executado à parte na base `e8958a57`, verificou o que acontece ao revogar acesso depois da cópia. Esse ensaio ficou fora dos 90 testes da prova.

1. Preparar uma instalação com pessoas e um canal fechado, como em `test/postgres-restore.test.ts`, com uma pessoa já tirada do canal antes da cópia.
2. Copiar a instalação.
3. Na origem, tirar do canal outra pessoa que estava nele. Conferir que `markRead` é recusado e que o canal some da abertura dela.
4. Restaurar a cópia numa instalação nova e entrar com a chave antiga dessa pessoa.

**Resultado.** Na instalação restaurada, a chave antiga voltou a funcionar e a pessoa pôde abrir o canal e marcar as mensagens como lidas. A remoção feita antes da cópia continuou valendo. O procedimento de recuperação precisa cumprir a condição 2 antes de qualquer uso real.

## Desvios e riscos

- **Medição.** Tudo rodou no processo de teste, com o PostgreSQL em Docker na mesma máquina e pool aquecido. A tabela da quarta execução vale para essa máquina e não indica o desempenho em produção. `opening.ts` e a migração `0003` não mudaram depois dessa execução.
- **Fora do servidor web.** `answerRpc` responde 7 dos 319 métodos e recusa os demais. `ChatSessions` faz o papel das conexões SSE nos testes.
- **Diferenças do SQLite.** O PostgreSQL mantém na mesma página as mensagens do mesmo milissegundo. Quando ainda há histórico visível, preserva o marcador `since` que o SQLite perde. Nos empates da 100ª resposta mais recente, os dois bancos podem escolher threads diferentes. Uma resposta cuja thread começa em outra conversa vem sem a mensagem original. O `sendMessage` responde depois do commit. A busca compara palavras no Node. Falta decidir quais dessas diferenças ficam.
- **Revogação posterior à cópia.** A instalação restaurada aceita as chaves e os vínculos do ponto da cópia, e o ensaio adicional confirmou que uma remoção posterior se perde. Até a condição 2, restaurar só cópias de teste.
- **Regras em duas versões.** `PostgresPeople`, `opening.ts` e `chat.ts` reescrevem partes das regras de `People` em código assíncrono. Os testes comparativos com o SQLite precisam continuar até o modo servidor deixar de usar o SQLite.
- **Mudanças simultâneas.** Um único servidor por instalação mantém o estado das páginas abertas em memória. Os casos tratados incluem uma página que fecha enquanto outra troca de conversa, uma abertura antiga que responde depois de uma nova e um aviso de remoção atrasado que chega depois de a pessoa voltar ao canal. Ligar isso ao SSE real traz os mesmos riscos.

## Reconstruir o núcleo?

A prova não indica reconstrução da maior parte do núcleo. O código em `src/core/postgres/` usa sem mudança as regras de acesso de `src/shared/access.ts`, `access-policy.ts` e `policy-people.ts`, a validação de parâmetros de `rpc-shapes.ts` e os tipos e eventos de `src/shared/rpc.ts`. Os contratos do [ADR 0002](../adr/0002-preservar-contrato-do-chat.md) continuam valendo.

O trabalho fica na persistência e em quem a chama. Na base `e8958a5`, uma contagem de símbolos com o compilador TypeScript achou 1.556 chamadas diretas a 233 métodos públicos de `Db`, em 29 arquivos de `src/` fora de `db.ts`. Dessas, 539 estão em `index.ts`, 393 em `runs.ts` e 157 em `people.ts`. A contagem mede acoplamento e não serve para calcular horas ou volume de código alterado.

## Trabalho restante por módulo

### Premissas das estimativas

- A unidade é a semana de esforço de uma pessoa em tempo integral. Cada faixa inclui testes comparativos com o SQLite e revisão independente.
- Cada item aparece uma vez. Equipes ficam na etapa 3 e o servidor web só no módulo 1.
- Documentos, wiki e WhatsApp continuam desativados no piloto, como diz a etapa 2. Instalações novas começam no PostgreSQL, e o importador do SQLite fica de fora até um cliente trazer uma base.

**Migração do servidor (etapa 2).** As faixas se apoiam no código medido.

| Módulo | Escopo | Evidência | Semanas | Depende de |
| --- | --- | --- | ---: | --- |
| 1. Servidor web | Ligar `answerServer`, `answerRpc` e `ChatSessions` ao HTTP e ao SSE. Trocar a abertura automática do SQLite e recusar métodos não migrados. | A estimativa pressupõe que `ChatSessions` cubra a abertura e o fechamento de [`/events`](../../src/server/index.ts#L502-L532) e o acompanhamento de páginas por [`Streams` e `Viewers`](../../src/server/people.ts#L94-L153). | 1 a 2 | |
| 2. Conversas | Conversas entre 2 pessoas, DMs, ciclo de vida dos canais, menções, imagens, arquivos e caixa de entrada | Parte das 539 chamadas de `index.ts` | 2 a 4 | 1 |
| 3. Pessoas e acesso | Remoção, papel, acesso restrito, dispositivos, chaves e os convites hoje recusados | 157 chamadas em `people.ts` | 1,5 a 3 | 1 |
| 4. Agentes, execuções e rotinas | Respostas dos agentes, aprovações, tarefas, memória, rotinas e habilidades | 393 chamadas em `runs.ts`, com 5.670 linhas | 5 a 9 | 2 |
| 5. Configurações e conectores | Configurações, conectores, cofre, segredos, contas, loja e miniapps | `connectors.ts`, `vault.ts`, `mini-apps.ts`, `store.ts` e outros | 2 a 4 | 1 |
| 6. Backup e recuperação | `pg_dump` automático, arquivos e `server.key` no mesmo ponto, cópia cifrada fora da VPS, reconciliação de revogações, invalidação de sessões e chaves, `backupNow` e as 4 operações de restauração | A prova cobre banco e segredos. O ensaio adicional mostrou que a restauração perde revogações posteriores à cópia. | 2 a 3 | 1 |
| **Subtotal** | | | **13,5 a 25** | |

**Demais etapas.** Esses módulos ficaram fora da prova. As faixas vêm só do escopo do plano e têm baixa confiança.

| Módulo | Semanas | Depende de |
| --- | ---: | --- |
| 7. Instalação e operação (`new-client`, Compose, HTTPS, monitoramento) | 2 a 3 | 6 |
| 8. Marca e white label | 1,5 a 3 | |
| 9. Identidade e equipes (etapa 3) | 4 a 7 | 1, 3 e 6 |
| 10. Reuniões na web (etapa 4) | 5 a 9 | 3 e 9 |
| **Subtotal** | **12,5 a 22** | |

O esforço total fica entre 26 e 47 semanas de uma pessoa. Na migração do servidor, a principal incerteza é o módulo 4, porque as execuções gravam enquanto as respostas chegam. Reestimar as faixas depois do módulo 1.

## Prazo revisto

O plano previa 5 dias úteis para a prova e 10 dias úteis de piloto, sem prazo para as etapas 2 a 4. Esforço e calendário são medidas diferentes. O esforço soma as semanas de todas as pessoas, e o calendário depende de quantas trabalham em paralelo e das dependências.

**Até o começo do piloto.** O quadro abaixo é um exemplo de distribuição com 2 pessoas em tempo integral.

| Pessoa | Ordem dos módulos | Semanas |
| --- | --- | ---: |
| A | 1, 2, 3, 9 e 10 | 13,5 a 25 |
| B | 8, 6, 5, 4 e 7 | 12,5 a 22 |

Com as duas pessoas no mesmo ponto das faixas, a recuperação de acessos (6) termina antes de A chegar às equipes (9), e as conversas (2) terminam antes de B chegar aos agentes (4). O calendário fica entre 13,5 e 25 semanas após a decisão, perto de 3 a 6 meses. Com uma pessoa, calendário e esforço coincidem, de 26 a 47 semanas.

**Validação.** Depois do começo, o piloto pede 10 dias úteis com 2 equipes, 3 reuniões de 30 min com 12 pessoas e um ensaio de restauração. São de 2 a 3 semanas de calendário sem correções. A liberação do primeiro cliente exige zero falhas de autorização. Se o cliente exigir os aplicativos, a etapa 6 entra nessa conta e ainda não tem estimativa.

## Decisão do mantenedor

**Pendente.** A recomendação ainda precisa de aprovação antes de começar o próximo marco.

## ADRs do piloto

- [0001, PostgreSQL por instalação](../adr/0001-postgresql-por-instalacao.md). A prova fez as verificações pedidas. Testou isolamento de 2 instalações, convite concorrente, leitura de canais com as mesmas permissões, restauração em ambiente limpo e abertura com 100 e 1.000 conversas. Na prova, [`openInstallation`](../../src/core/postgres/installation.ts) falha se o PostgreSQL estiver fora do ar, sem gravar no SQLite. O [servidor web atual](../../src/core/index.ts#L147) ainda abre o SQLite.
- [0002, contrato do chat](../adr/0002-preservar-contrato-do-chat.md). Os métodos migrados mantêm parâmetros, respostas e eventos, e os eventos só saem após o commit.
