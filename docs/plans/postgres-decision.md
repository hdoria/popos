# Decisão sobre a migração para PostgreSQL

**Decisão do mantenedor em 18/12/2026.** Corrigir e validar a recuperação de acessos antes de iniciar a integração do servidor web com o PostgreSQL. A prova de recuperação passou em instalações de teste. A versão web com PostgreSQL foi validada localmente. O piloto com usuários reais continua bloqueado.

A [prova de persistência](enterprise-pilot.md#1-prova-de-persistência-em-5-dias-úteis) mostrou que restaurar uma cópia pode devolver acesso a quem saiu de um canal fechado. Os [resultados](../postgres-results.md) incluem as condições, as versões e os testes. Os prazos abaixo são estimativas.

## O que libera a integração web

O módulo 6a foi validado sem HTTP ou SSE, em duas instalações descartáveis. O [teste de regressão](../../test/postgres-restore-revocation.test.ts) cobre o [cenário que reproduziu a falha](#ensaio-adicional-de-restauração). A prova usa um registro de revogações separado da instalação e da cópia.

- [x] Na prova, manter o registro de revogações fora do diretório da instalação de teste, separado do backup. Antes de reabrir a instalação, invalidar as sessões e chaves recuperadas e reaplicar as revogações posteriores à cópia. Se não for possível conferir o registro, a instalação deve permanecer fechada.
- [x] Remover uma pessoa do canal antes do backup e outra depois. Restaurar a cópia e verificar que as credenciais antigas falham. Após nova autenticação, confirmar que as duas pessoas removidas do canal continuam sem acesso ao histórico, ao envio, à leitura e aos eventos desse canal.
- [x] Confirmar que quem continua no canal consegue entrar com uma nova chave, ler e enviar mensagens. Repetir após reiniciar a instalação e conferir que a outra instalação permanece intacta.

O módulo 1 passou nos testes HTTP e SSE com PostgreSQL. Os [resultados do servidor web](#resultado-do-servidor-web) se referem a instalações novas com dados fictícios.

Na etapa 2, implementar também os convites com acesso restrito e os de retorno de pessoas removidas. Comparar as permissões com as do SQLite antes de liberar o piloto.

## Critérios da decisão

| Critério | Situação | O que falta |
| --- | --- | --- |
| Fluxo completo no PostgreSQL | Atendido no chat web local | Verificar no destino do piloto |
| Sem consulta por conversa na abertura | Atendido na prova inicial do núcleo, com 8 comandos em 100 e 1.000 conversas. A medição web inclui aberturas simultâneas e pool frio. | Conferir com tráfego na VPS |
| Recuperação de acessos | Atendida na prova (6a). A restauração recusou as credenciais antigas e manteve as remoções anteriores e posteriores à cópia. | O [backup cifrado](../backup.md) repete essas regras numa instalação completa, em teste local. Falta o ensaio com VPS e armazenamento externo reais (6b). |
| Paridade de acesso | Parcial. A prova recusa [convites com acesso restrito e de retorno de pessoas removidas](../../test/postgres-invites.test.ts#L217-L219). A comparação da abertura não incluiu pessoas com acesso restrito. | Implementar os dois tipos de convite no módulo 3 e comparar a abertura nos dois bancos. |
| Isolamento entre instalações e canais | Atendido no servidor web, antes e depois do reinício | Validar a configuração da VPS |

## Ensaio adicional de restauração

Um teste automatizado com Vitest, executado à parte na base `e8958a57`, verificou o que acontece ao revogar acesso depois da cópia. Esse ensaio ficou fora dos 90 testes da prova.

1. Preparar uma instalação com pessoas e um canal fechado, como em `test/postgres-restore.test.ts`, com uma pessoa já tirada do canal antes da cópia.
2. Copiar a instalação.
3. Na origem, tirar do canal outra pessoa que estava nele. Conferir que `markRead` é recusado e que o canal some da abertura dela.
4. Restaurar a cópia numa instalação nova e entrar com a chave antiga dessa pessoa.

**Antes da correção.** Repetimos o ensaio na versão `d43cb06c`. A chave antiga voltou a funcionar e a pessoa removida depois do backup pôde ler o canal. A remoção anterior à cópia continuou valendo.

**Depois da correção.** No mesmo ensaio, a instalação recusou a chave antiga. O teste de regressão também confirmou que as duas pessoas removidas continuaram sem acesso ao canal mesmo depois de entrar com novas chaves. Quem continuou no canal pôde ler e enviar mensagens. O resultado se manteve após o reinício e a outra instalação ficou intacta. O [guia de recuperação](../postgres-restore.md) descreve o procedimento e seus limites.

## Desvios e riscos

- **Medição.** A prova inicial mediu o núcleo com o pool aquecido. O código de `opening.ts` mudou desde então. A [medição pelo HTTP](#tempo-de-abertura-pelo-http) cobre o servidor com o pool aquecido e frio.
- **Cobertura parcial.** A página usa os métodos anunciados em `postgres.methods`. Arquivos, documentos e conectores continuam fora dessa versão.
- **Diferenças do SQLite.** O PostgreSQL mantém na mesma página as mensagens do mesmo milissegundo. Quando ainda há histórico visível, preserva o marcador `since` que o SQLite perde. Nos empates da 100ª resposta mais recente, os dois bancos podem escolher threads diferentes. Uma resposta cuja thread começa em outra conversa vem sem a mensagem original. O `sendMessage` responde depois do commit. A busca compara palavras no Node. Falta decidir quais dessas diferenças ficam.
- **Registro de revogações.** A restauração recusa registros ausentes, incompletos ou de outra instalação. A prova pressupõe uma única instância escrevendo no registro. Uma versão antiga, inteira, pode omitir remoções posteriores à cópia. Antes do piloto, validar como proteger o registro e verificar se ele está atualizado fora da VPS.
- **Regras em duas versões.** `PostgresPeople`, `opening.ts` e `chat.ts` reescrevem partes das regras de `People` em código assíncrono. Os testes comparativos com o SQLite precisam continuar até o modo servidor deixar de usar o SQLite.
- **Mudanças simultâneas.** Um único servidor por instalação mantém o estado das páginas abertas em memória. Os casos tratados incluem uma página que fecha enquanto outra troca de conversa, uma abertura antiga que responde depois de uma nova e um aviso de remoção atrasado que chega depois de a pessoa voltar ao canal. Ligar isso ao SSE real traz os mesmos riscos.

## Resultado do servidor web

**Recomendação.** Seguir com os módulos 2, 3 e 5. O [servidor](../../src/server/postgres-chat.ts) passou a ligar a página ao PostgreSQL. Mantivemos [ChatSessions](../../src/core/postgres/sessions.ts) e o [transporte SSE](../../src/server/event-stream.ts) da base `d43cb06c`. A camada web passou a ordenar eventos durante a abertura, descartar dados desatualizados e encerrar as conexões de quem foi removido. Isso preservou o contrato do chat sem exigir a reescrita que justificaria reavaliar o Tucano.

**Decisão do mantenedor em 20/12/2026.** Seguir com o Tucano e ampliar o suporte a PostgreSQL nos [módulos 2, 3 e 5](#esforço-restante-depois-dos-módulos-1-e-6a). A integração preservou as sessões e a entrega de eventos. A prioridade é completar as conversas e o acesso das pessoas. No módulo 5, as configurações necessárias ao uso diário vêm antes da loja e dos miniapps.

O piloto continua local, com dados fictícios. Antes de convidar usuários reais, precisamos validar as permissões, a restauração e a operação na VPS. A implantação depende de uma decisão separada.

O [teste HTTP](../../test/postgres-web-chat.test.ts) usou duas instalações com os mesmos IDs. As chaves e as conexões ficaram separadas. Ao remover uma pessoa do canal fechado, as duas abas dela perderam as mensagens, o histórico, a busca, o envio e a leitura. A outra pessoa continuou recebendo mensagens. Depois da remoção da instalação, as duas conexões terminaram e a chave antiga continuou recusada após o reinício.

Os testes reproduziram duas falhas na integração dos agentes. Uma aba podia receber instruções antigas após a perda de permissão. Uma concessão durante a abertura podia habilitar o editor com instruções em branco. Agora o servidor lê a permissão e as instruções no mesmo ponto do banco e descarta eventos antigos. Os [testes dos agentes](../../test/postgres-web-agents.test.ts) cobrem essas trocas.

### Tempo de abertura pelo HTTP

Medição local com o servidor de `db24475d` e o cliente HTTP de `09124dd0`. Para repetir a medição, use `09124dd0`, que contém os dois. Mac com Apple M5 Max, 64 GiB, macOS 26.7.3, Node.js 24.22.3, Docker 29.5.2 em Colima com 4 CPUs e 7,74 GiB e PostgreSQL 18.7. Outros testes locais usaram a mesma máquina. Para repetir com Docker e as dependências instaladas, rode na raiz do repositório com Node.js 24.

```sh
npm run build
POSTGRES_PROOF=1 POSTGRES_WEB_OPENING=1 npx vitest run test/postgres-web-opening.test.ts --reporter=verbose
```

O [teste](../../test/postgres-web-opening.test.ts) mede do início de `GET /events` até a leitura da resposta JSON de `snapshot` pelo SSE. O cliente HTTP do Node pede gzip, identifica-se como navegador e confere o cabeçalho de compressão da resposta. Inclui autenticação, `hello`, `POST /rpc` e a resposta da aplicação em HTTP local. O servidor já está ouvindo. Não inclui renderização, TLS, latência externa ou resposta de IA.

O canal geral e o canal fechado do dono têm uma mensagem cada. As outras conversas são canais abertos com três mensagens cada. Em 100 conversas, o dono recebe 100 conversas e 296 mensagens. O membro recebe 99 e 295. Em 1.000, os totais são 1.000 e 2.996 para o dono, 999 e 2.995 para o membro. Cada abertura confere identidade, quantidades e acesso ao canal fechado e à sua mensagem.

Na série individual, cada abertura termina antes de a seguinte começar. Na simultânea, dono e membro abrem juntos. Com conexões disponíveis, descartamos três rodadas por série e medimos 20 por pessoa. Com o pool frio, esperamos a expiração das conexões e verificamos em `pg_stat_activity` que o papel da aplicação tinha zero conexões antes de cada par. O PostgreSQL continua ligado. Em cinco amostras, o p95 é o maior valor observado.

| Conversas | Condição | Amostras por pessoa | Dono mediana (ms) | Dono p95 (ms) | Membro mediana (ms) | Membro p95 (ms) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | Individual, pool aquecido | 20 | 8,36 | 9,20 | 8,39 | 10,08 |
| 100 | Simultânea, pool aquecido | 20 | 8,05 | 8,77 | 8,34 | 9,17 |
| 100 | Simultânea, pool frio | 5 | 26,94 | 43,37 | 27,47 | 41,48 |
| 1.000 | Individual, pool aquecido | 20 | 23,83 | 30,13 | 25,22 | 27,07 |
| 1.000 | Simultânea, pool aquecido | 20 | 26,87 | 30,52 | 29,23 | 32,60 |
| 1.000 | Simultânea, pool frio | 5 | 65,68 | 76,17 | 68,01 | 79,29 |

Não testamos carga sustentada, mais de duas aberturas simultâneas, falha de rede, contenção entre empresas na mesma VPS ou recuperação operacional. Use estes tempos como referência local. A escolha de recursos da VPS depende de uma medição no destino.

## Reconstruir o núcleo?

A prova não indica reconstrução da maior parte do núcleo. O código em `src/core/postgres/` usa sem mudança as regras de acesso de `src/shared/access.ts`, `access-policy.ts` e `policy-people.ts`, a validação de parâmetros de `rpc-shapes.ts` e os tipos e eventos de `src/shared/rpc.ts`. Os contratos do [ADR 0002](../adr/0002-preservar-contrato-do-chat.md) continuam valendo.

O trabalho fica na persistência e em quem a chama. Na base `e8958a5`, uma contagem de símbolos com o compilador TypeScript achou 1.556 chamadas diretas a 233 métodos públicos de `Db`, em 29 arquivos de `src/` fora de `db.ts`. Dessas, 539 estão em `index.ts`, 393 em `runs.ts` e 157 em `people.ts`. A contagem mede acoplamento e não serve para calcular horas ou volume de código alterado.

## Trabalho restante por módulo

### Premissas das estimativas

- A unidade é a semana de esforço de uma pessoa em tempo integral. Cada faixa inclui testes comparativos com o SQLite e revisão independente.
- Cada item aparece uma vez. Equipes ficam na etapa 3 e o servidor web só no módulo 1.
- Documentos, wiki e WhatsApp continuam desativados no piloto, como diz a etapa 2. Instalações novas começam no PostgreSQL, e o importador do SQLite fica de fora até um cliente trazer uma base.

### Esforço restante depois dos módulos 1 e 6a

A estimativa inicial de 26 a 47 semanas de uma pessoa incluía o servidor web e a recuperação de acesso. A revisão abaixo considera o que já funciona no navegador com o PostgreSQL, inclusive os agentes. São estimativas de engenharia por escopo. Os tempos de resposta do chat não medem o esforço de desenvolvimento.

| Módulo | Entregue e pendente | Semanas de uma pessoa | Depende de |
| --- | --- | ---: | --- |
| 2. Conversas | Já há canais, conversa entre duas pessoas, DMs de agentes e menções. Completar o ciclo dos canais, anexos, caixa de entrada e paridade de histórico. | 1,5 a 3 | 1 |
| 3. Pessoas e acesso | Papéis personalizados, remoção e convites comuns funcionam. Faltam convites restritos e de retorno, gestão de dispositivos e chaves e comparação dos acessos. | 1 a 2 | 1 |
| 4. Agentes, execuções e rotinas | O chat usa uma fila de respostas da OpenAI. Faltam ferramentas, aprovações, tarefas, memória, rotinas e habilidades. É a maior incerteza da migração do servidor. | 4 a 8 | 2 |
| 5. Configurações e conectores | Cada pessoa já escolhe o tema. Configurações gerais, conectores, cofre, contas, loja e miniapps mantêm a faixa anterior. | 2 a 4 | 1 |
| 6b. Backup operacional | Os comandos de [cópia cifrada e restauração](../backup.md) estão prontos e testados com Docker numa só máquina. Faltam o armazenamento externo, o agendamento em uso e a restauração numa VPS limpa com dados em volume real. | 1,5 a 3 | 1 |
| 7. Instalação e operação | Automatizar provisionamento, limites por instalação, HTTPS e monitoramento. O limite superior inclui testar instalações que disputam a mesma VPS. | 2 a 4 | 6b |
| 8. Marca | Manifesto e `BRAND_DIR` funcionam na web. Faltam IDs próprios e testes de troca de nome junto com atualização e restauração. | 0,5 a 1,5 | Implementação independente. Ensaio final com 6b. |
| 9. Identidade e equipes | Os papéis já dão permissões. Faltam OIDC, equipes, origem das concessões e suspensão. | 4 a 7 | 3 e 6b |
| 10. Reuniões na web | Integrar a interface e o LiveKit. Aplicar e revogar o acesso à mídia conforme a conversa, como pede o [ADR 0004](../adr/0004-acesso-as-reunioes.md). | 5 a 9 | 3 e 9 |

## Prazo revisto

Esta conta cobre o plano empresarial completo até o início do piloto com duas equipes. A versão local de chat para testes já pode ser usada à parte.

- Uma pessoa em tempo integral precisa de **21,5 a 41,5 semanas**. Os módulos 2 a 6b somam 10 a 20 semanas e os módulos 7 a 10 somam 11,5 a 21,5.
- Com duas pessoas em tempo integral, A faz 2, 3, 9 e 10 em 11,5 a 21 semanas. B faz 6b, 5, 4, 7 e 8 em 10 a 20,5 semanas. Nos dois extremos das faixas, B termina 6b antes de A iniciar 9, e A termina 2 antes de B iniciar 4.
- Nesse cenário, o piloto começa em **11,5 a 21 semanas**. Se os módulos ficarem em pontos diferentes das faixas, pode haver espera pelas dependências. Ainda falta medir o trabalho de operação e reuniões em uma VPS.

**Validação do piloto.** Reserve mais 2 a 3 semanas de calendário para 10 dias úteis de uso por duas equipes, três reuniões de 30 minutos com 12 pessoas e um ensaio de restauração. São **13,5 a 24 semanas** no cenário com duas pessoas, sem contar correções. A liberação exige zero falhas de autorização. Aplicativos e importação de uma base SQLite ficam fora desta estimativa.

## ADRs do piloto

- [0001, PostgreSQL por instalação](../adr/0001-postgresql-por-instalacao.md). A prova fez as verificações pedidas. Testou isolamento de 2 instalações, convite concorrente, leitura de canais com as mesmas permissões, restauração em ambiente limpo e abertura com 100 e 1.000 conversas. Na prova, [`openInstallation`](../../src/core/postgres/installation.ts) falha se o PostgreSQL estiver fora do ar, sem gravar no SQLite. O [servidor web](../../src/server/postgres-mode.ts) seleciona PostgreSQL quando a instalação define `TUCANO_DATABASE_URL`. Sem essa configuração, o padrão ainda é SQLite.
- [0002, contrato do chat](../adr/0002-preservar-contrato-do-chat.md). Os métodos migrados mantêm parâmetros, respostas e eventos, e os eventos só saem após o commit.
