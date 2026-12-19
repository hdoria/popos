# Decisão sobre a migração para PostgreSQL

**Decisão do mantenedor em 18/12/2026.** Corrigir e validar a recuperação de acessos antes de iniciar a integração do servidor web com o PostgreSQL. A prova de recuperação passou em instalações de teste. O servidor web ainda usa SQLite e o piloto com usuários reais continua bloqueado.

A [prova de persistência](enterprise-pilot.md#1-prova-de-persistência-em-5-dias-úteis) mostrou que restaurar uma cópia pode devolver acesso a quem saiu de um canal fechado. Os [resultados](../postgres-results.md) incluem as condições, as versões e os testes. Os prazos abaixo são estimativas.

## O que libera a integração web

O módulo 6a foi validado sem HTTP ou SSE, em duas instalações descartáveis. O [teste de regressão](../../test/postgres-restore-revocation.test.ts) cobre o [cenário que reproduziu a falha](#ensaio-adicional-de-restauração). A prova usa um registro de revogações separado da instalação e da cópia.

- [x] Na prova, manter o registro de revogações fora do diretório da instalação de teste, separado do backup. Antes de reabrir a instalação, invalidar as sessões e chaves recuperadas e reaplicar as revogações posteriores à cópia. Se não for possível conferir o registro, a instalação deve permanecer fechada.
- [x] Remover uma pessoa do canal antes do backup e outra depois. Restaurar a cópia e verificar que as credenciais antigas falham. Após nova autenticação, confirmar que as duas pessoas removidas do canal continuam sem acesso ao histórico, ao envio, à leitura e aos eventos desse canal.
- [x] Confirmar que quem continua no canal consegue entrar com uma nova chave, ler e enviar mensagens. Repetir após reiniciar a instalação e conferir que a outra instalação permanece intacta.

A integração web (módulo 1) é o próximo passo. Repetir convite, canal fechado, mensagens, leituras, revogação e isolamento entre instalações e canais pelo servidor HTTP com eventos SSE e PostgreSQL, sem abrir o SQLite no modo servidor. Validar esse fluxo antes das etapas 3 e 4.

Na etapa 2, implementar também os convites com acesso restrito e os de retorno de pessoas removidas. Comparar as permissões com as do SQLite antes de liberar o piloto. Se a integração web exigir reescrever as sessões e os eventos além do que `ChatSessions` já faz, reavaliar o Tucano antes de investir nos aplicativos.

## Critérios da decisão

| Critério | Situação | O que falta |
| --- | --- | --- |
| Fluxo completo no PostgreSQL | Atendido no processo de teste | Rodar pelo servidor web |
| Sem consulta por conversa na abertura | Atendido, com 8 comandos em 100 e 1.000 conversas | Medir aberturas simultâneas e pool frio |
| Recuperação de acessos | Atendida na prova (6a). A restauração recusou as credenciais antigas e manteve as remoções anteriores e posteriores à cópia. | Integrar o backup de arquivos e repetir o ensaio com cópia cifrada e registro de revogações fora da VPS (6b). |
| Paridade de acesso | Parcial. A prova recusa [convites com acesso restrito e de retorno de pessoas removidas](../../test/postgres-invites.test.ts#L217-L219). A comparação da abertura não incluiu pessoas com acesso restrito. | Implementar os dois tipos de convite no módulo 3 e comparar a abertura nos dois bancos. |
| Isolamento entre instalações e canais | Atendido nos testes | Repetir pelo servidor web |

## Ensaio adicional de restauração

Um teste automatizado com Vitest, executado à parte na base `e8958a57`, verificou o que acontece ao revogar acesso depois da cópia. Esse ensaio ficou fora dos 90 testes da prova.

1. Preparar uma instalação com pessoas e um canal fechado, como em `test/postgres-restore.test.ts`, com uma pessoa já tirada do canal antes da cópia.
2. Copiar a instalação.
3. Na origem, tirar do canal outra pessoa que estava nele. Conferir que `markRead` é recusado e que o canal some da abertura dela.
4. Restaurar a cópia numa instalação nova e entrar com a chave antiga dessa pessoa.

**Antes da correção.** Repetimos o ensaio na versão `d43cb06c`. A chave antiga voltou a funcionar e a pessoa removida depois do backup pôde ler o canal. A remoção anterior à cópia continuou valendo.

**Depois da correção.** No mesmo ensaio, a instalação recusou a chave antiga. O teste de regressão também confirmou que as duas pessoas removidas continuaram sem acesso ao canal mesmo depois de entrar com novas chaves. Quem continuou no canal pôde ler e enviar mensagens. O resultado se manteve após o reinício e a outra instalação ficou intacta. O [guia de recuperação](../postgres-restore.md) descreve o procedimento e seus limites.

## Desvios e riscos

- **Medição.** Tudo rodou no processo de teste, com o PostgreSQL em Docker na mesma máquina e pool aquecido. A tabela da quarta execução vale para essa máquina e não indica o desempenho em produção. `opening.ts` e a migração `0003` não mudaram depois dessa execução.
- **Fora do servidor web.** `answerRpc` responde 7 dos 319 métodos e recusa os demais. `ChatSessions` faz o papel das conexões SSE nos testes.
- **Diferenças do SQLite.** O PostgreSQL mantém na mesma página as mensagens do mesmo milissegundo. Quando ainda há histórico visível, preserva o marcador `since` que o SQLite perde. Nos empates da 100ª resposta mais recente, os dois bancos podem escolher threads diferentes. Uma resposta cuja thread começa em outra conversa vem sem a mensagem original. O `sendMessage` responde depois do commit. A busca compara palavras no Node. Falta decidir quais dessas diferenças ficam.
- **Registro de revogações.** A restauração recusa registros ausentes, incompletos ou de outra instalação. A prova pressupõe uma única instância escrevendo no registro. Uma versão antiga, inteira, pode omitir remoções posteriores à cópia. Antes do piloto, validar como proteger o registro e verificar se ele está atualizado fora da VPS.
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

**Migração do servidor (etapa 2).** As estimativas abaixo são as da decisão inicial. As 2 a 3 semanas do módulo 6 incluíam a recuperação de acessos (6a) e o backup operacional (6b). Falta reestimar a parte operacional.

| Módulo | Escopo | Evidência | Semanas | Depende de |
| --- | --- | --- | ---: | --- |
| 1. Servidor web | Ligar `answerServer`, `answerRpc` e `ChatSessions` ao HTTP e ao SSE. Trocar a abertura automática do SQLite e recusar métodos não migrados. | A estimativa pressupõe que `ChatSessions` cubra a abertura e o fechamento de [`/events`](../../src/server/index.ts#L502-L532) e o acompanhamento de páginas por [`Streams` e `Viewers`](../../src/server/people.ts#L94-L153). | 1 a 2 | 6a validado |
| 2. Conversas | Conversas entre 2 pessoas, DMs, ciclo de vida dos canais, menções, imagens, arquivos e caixa de entrada | Parte das 539 chamadas de `index.ts` | 2 a 4 | 1 |
| 3. Pessoas e acesso | Remoção, papel, acesso restrito, dispositivos, chaves e os convites hoje recusados | 157 chamadas em `people.ts` | 1,5 a 3 | 1 |
| 4. Agentes, execuções e rotinas | Respostas dos agentes, aprovações, tarefas, memória, rotinas e habilidades | 393 chamadas em `runs.ts`, com 5.670 linhas | 5 a 9 | 2 |
| 5. Configurações e conectores | Configurações, conectores, cofre, segredos, contas, loja e miniapps | `connectors.ts`, `vault.ts`, `mini-apps.ts`, `store.ts` e outros | 2 a 4 | 1 |
| 6. Backup e recuperação | **6a.** Recuperação de acessos validada na prova. **6b.** Integrar `pg_dump` automático, arquivos e `server.key` no mesmo ponto, cópia cifrada fora da VPS, `backupNow` e as 4 operações de restauração. | A prova cobre banco e segredos. O ensaio com a cópia operacional continua pendente. | 2 a 3 | 6a concluído. 6b depende de 1. |
| **Subtotal** | | | **13,5 a 25** | |

**Demais etapas.** Esses módulos ficaram fora da prova. As faixas vêm só do escopo do plano e têm baixa confiança.

| Módulo | Semanas | Depende de |
| --- | ---: | --- |
| 7. Instalação e operação (`new-client`, Compose, HTTPS, monitoramento) | 2 a 3 | 6b |
| 8. Marca e white label | 1,5 a 3 | |
| 9. Identidade e equipes (etapa 3) | 4 a 7 | 1, 3 e 6b |
| 10. Reuniões na web (etapa 4) | 5 a 9 | 3 e 9 |
| **Subtotal** | **12,5 a 22** | |

A estimativa inicial somava 26 a 47 semanas de uma pessoa, incluindo o módulo 6a. Na migração do servidor, a principal incerteza é o módulo 4, porque as execuções gravam enquanto as respostas chegam. Reestimar o módulo 6b antes de fixar o prazo. Revisar as faixas depois do módulo 1.

## Prazo revisto

O plano previa 5 dias úteis para a prova e 10 dias úteis de piloto, sem prazo para as etapas 2 a 4. Esforço e calendário são medidas diferentes. O esforço soma as semanas de todas as pessoas, e o calendário depende de quantas trabalham em paralelo e das dependências.

**Até o começo do piloto.** O calendário abaixo começa na integração web. A validação do módulo 6a já foi concluída.

Neste exemplo, duas pessoas trabalham em tempo integral a partir da validação da recuperação.

| Pessoa | Ordem dos módulos depois da validação de 6a |
| --- | --- |
| A | 1, 2, 3, 9 e 10 |
| B | 8, 6b, 5, 4 e 7 |

B depende do servidor web (1) para integrar os backups (6b) e das conversas (2) para iniciar os agentes (4). A depende de 6b para começar as equipes (9). Se todos os módulos ficarem no mesmo ponto das respectivas faixas de esforço, A termina por último. A estimativa é de **13,5 a 25 semanas a partir do início da integração web**.

**Validação do piloto.** A partir daí, o piloto pede 10 dias úteis com 2 equipes, 3 reuniões de 30 min com 12 pessoas e um ensaio de restauração. São de 2 a 3 semanas de calendário sem correções. A liberação do primeiro cliente exige zero falhas de autorização. Se o cliente exigir os aplicativos, a etapa 6 entra nessa conta e ainda não tem estimativa.

## ADRs do piloto

- [0001, PostgreSQL por instalação](../adr/0001-postgresql-por-instalacao.md). A prova fez as verificações pedidas. Testou isolamento de 2 instalações, convite concorrente, leitura de canais com as mesmas permissões, restauração em ambiente limpo e abertura com 100 e 1.000 conversas. Na prova, [`openInstallation`](../../src/core/postgres/installation.ts) falha se o PostgreSQL estiver fora do ar, sem gravar no SQLite. O [servidor web atual](../../src/core/index.ts#L147) ainda abre o SQLite.
- [0002, contrato do chat](../adr/0002-preservar-contrato-do-chat.md). Os métodos migrados mantêm parâmetros, respostas e eventos, e os eventos só saem após o commit.
