# Piloto empresarial sobre o Tucano

Plano de implementação de 17/12/2026, revisado em 20/12/2026. **PopOS é um nome provisório.**

Uma pessoa sai de Vendas no meio de uma reunião restrita a essa equipe. Ela deve perder o áudio, o vídeo e o acesso ao agente de propostas. Se também trabalha em Operações, precisa continuar nos canais que essa equipe liberou. A tela de pessoas deve mostrar ao administrador a origem de cada acesso.

Esse é o teste do piloto. A primeira entrega cobre a web, com uma instalação por empresa e PostgreSQL próprio. A primeira semana serve pra medir o custo de migrar o servidor. As tarefas abaixo descrevem o trabalho proposto.

## Ponto de partida

| Área | O que existe no Tucano | O que falta pro piloto |
|---|---|---|
| Servidor | [Tucano 0.7.1, a0f0173](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/docs/server.md) usa Node e SQLite. Oferece Docker, web e pareamento de dispositivos. | Migrar a persistência para PostgreSQL e automatizar a instalação, a atualização e a recuperação de cada empresa. |
| Pessoas | Há [dono, administrador e membro](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/core/policy-people.ts#L31-L62), convites e [escopos individuais](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/shared/access.ts). Os setores agrupam agentes. | Equipes de pessoas, gestores locais, identidade corporativa, suspensão e explicação de cada acesso. |
| Marca | O espaço já tem nome e imagem. | Aplicar a marca da empresa nos convites, na web e nas notificações. Permitir trocar o nome do produto separadamente. |
| Reuniões | O chat já conhece as conversas e seus participantes. | Autorizar cada entrada pelo chat. Integrar o servidor de mídia ao ciclo da chamada. |

## Arquitetura e limites

- **[Uma instalação por empresa](../adr/0001-postgresql-por-instalacao.md).** Uma VPS pode receber várias instalações, com limites de CPU e memória e volumes separados para cada uma. Usar Docker Compose com o servidor Node.js, PostgreSQL em volume persistente, serviço de voz em Python e LiveKit. Restringir o banco à rede interna. Separar as credenciais de migração das credenciais da aplicação.
- **Um servidor ativo por instalação no piloto.** Preservar o protocolo RPC e os eventos SSE. Os apps falam com o servidor. Manter as regras de acesso no servidor e validar as permissões nas consultas. As conexões de eventos e a execução de rotinas ainda dependem do processo Node.
- **Uma versão do produto.** Preservar o histórico do Tucano e o remoto `upstream`. Fixar as versões das imagens. Desenvolver os adaptadores e as telas no fork e revisar a [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0), os avisos de modificação e as licenças de terceiros antes de distribuir.
- **Um app por plataforma.** A tela de conversa mostra os agentes disponíveis e o botão de reunião. Administração reúne equipes, convites, consumo e auditoria. Ao trocar de servidor, o app carrega a marca da empresa ativa.
- **Operação.** Acompanhar versão, saúde, uso de disco e data do backup por instalação. O acesso do suporte ao conteúdo exige autorização temporária com registro de quem concedeu e de quem usou.

## Tecnologias do piloto e critérios para usar Rust

**Decisão.** Manter Node.js e TypeScript no servidor e no motor de agentes, React na web e o serviço de voz em Python com LiveKit. O [servidor do Tucano](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/server/index.ts#L924-L935) carrega o mesmo núcleo usado pelo Electron. A migração precisa preservar a [API compartilhada de 319 métodos](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/shared/rpc.ts#L61-L410), os [11 adaptadores de execução](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/core/index.ts#L570-L580) e as aprovações enquanto o acesso ao banco passa a ser assíncrono.

**Rust no servidor.** Se, depois da migração do banco, as medições apontarem um módulo que atrase o chat por uso intenso de CPU, testar esse módulo isoladamente em Rust. Comparar a latência, o consumo de CPU e a memória com a mesma carga em TypeScript.

## Quem pode fazer o quê

| Papel proposto | Permissão | Limite |
|---|---|---|
| Dono da empresa | Nomeia administradores, define identidade, integrações e políticas. | Preservar um dono ativo. Transferência exige confirmação e registro. |
| Administrador | Convida e suspende membros, cria equipes, designa gestores e libera canais e agentes para cada equipe. | Só o dono administra outros administradores. Restringir alterações de conectores e aprovações globais ao dono no piloto. |
| Gestor de equipe | É membro com função local. Inclui e remove membros existentes da sua equipe. Quem entra recebe os recursos que o dono ou um administrador liberou para ela. | Não promove pessoas, não altera integrações e não concede recursos de outra equipe. |
| Membro | Conversa, inicia e atende chamadas nos espaços permitidos, usa agentes e solicita acessos. | Não ganha poderes administrativos ao receber uma tarefa ou uma aprovação delegada. |

**Exemplo de aceite.** Uma pessoa está em Vendas e Operações. Ao sair de Vendas, perde o agente de propostas e mantém o canal geral concedido pelas duas equipes. A tela mostra a origem de cada permissão. Nem o dono entra numa conversa privada da qual não participa.

**Regra de acesso.** Uma conta suspensa perde todo o acesso. Para contas ativas, somar as concessões diretas e as das equipes ativas. Exigir participação explícita em canal fechado. Em conversa privada entre 2 pessoas, só entram as 2. Remover um vínculo elimina apenas o acesso que dependia dele. Negar escopos inválidos.

## Ordem de execução

A prova de recuperação de acessos foi concluída em instalações descartáveis. A primeira versão web com PostgreSQL e marca por instalação foi validada localmente. Ver [resultado, limites e estimativas](postgres-decision.md#resultado-do-servidor-web). As equipes precisam da identidade e do PostgreSQL. As chamadas dependem da mesma política de acesso das conversas.

### 1. Prova de persistência em 5 dias úteis

- [x] **Dia 1.** Preparar duas instalações isoladas com dados fictícios e PostgreSQL. Inventariar o [banco principal](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/core/db.ts#L1012-L1044), os bancos de documentos, wiki e WhatsApp e os arquivos em disco. Modelar pessoas, convites, chaves de sessão, preferências e auditoria para [aceitar o convite em uma transação](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/core/people.ts#L868-L901). Incluir canais, mensagens, leituras e rotinas de teste. **Feito** na [prova com duas instalações](../postgres-proof.md), com PostgreSQL 18.7, e no [inventário dos dados](../chat-baseline.md#where-an-install-keeps-its-data).
  - [ ] A versão do PostgreSQL na VPS ainda está em aberto. Confirmar que é a mesma da prova ou repetir a prova com a versão escolhida.
- [x] **Dias 2 e 3.** Adaptar em TypeScript um fluxo completo da API existente. Aceitar convite, abrir canal fechado, enviar mensagem e atualizar os não lidos. Usar operações assíncronas em `src/core/postgres/`. Fazer duas tentativas simultâneas com o mesmo convite e verificar que apenas uma cria o vínculo. Simular falha no meio da transação e confirmar que não sobra vínculo parcial. **Feito no processo de teste**, sem o servidor web, em [aceitar convite](../postgres-proof.md#accepting-an-invite) e [canal fechado](../postgres-proof.md#talking-in-a-closed-channel).
- [ ] **Dias 4 e 5.** Filtrar os canais acessíveis antes de [buscar as mensagens](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/core/db.ts#L1968-L2003) em lote. Medir consultas e latência do `snapshot` inteiro para dono e membro com 100 e 1.000 conversas. Ler o [limite de histórico](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/core/people.ts#L319-L350) uma vez por abertura e preservar o histórico anterior reservado ao dono. Verificar saídas idênticas em paginação, empates de horário, respostas em threads e rotinas. Revogar acesso ao canal, reconectar e confirmar que o histórico e os eventos deixam de chegar. Ensaiar restauração numa instalação limpa. **Feito em parte.** Os bancos tratam de forma diferente as mensagens com o mesmo horário no fim da página. Falta testar o empate na 100ª resposta. O pedido da rotina e a resposta do agente coincidiram nos dois bancos. A abertura no PostgreSQL ainda não inclui a lista de rotinas, e a prova não permite criá-las. A restauração inicial perdeu uma revogação posterior à cópia. A correção foi validada no módulo 6a. Ver os [resultados](../postgres-results.md).
- [x] **Decisão do mantenedor em 18/12/2026.** Corrigir e validar a recuperação antes de iniciar a integração web. Os [critérios de aceite](postgres-decision.md#o-que-libera-a-integração-web) e o [prazo revisto](postgres-decision.md#prazo-revisto) estão registrados. O piloto com usuários reais continua bloqueado.

### 2. Servidor, marca do produto e white label

- [x] **Recuperação de acessos (6a).** Em duas instalações descartáveis, verificamos a invalidação das credenciais recuperadas, as remoções anteriores e posteriores à cópia, o reinício e o isolamento. Ver [resultados e limites](postgres-decision.md#ensaio-adicional-de-restauração).
- [x] **Decisão do mantenedor em 20/12/2026.** [Seguir com o Tucano](postgres-decision.md#resultado-do-servidor-web). A validação continua local.
- [ ] Priorizar os [módulos da migração](postgres-decision.md#esforço-restante-depois-dos-módulos-1-e-6a) de conversas e anexos (2), pessoas e acesso (3) e configurações de uso diário (5). Versionar o esquema em `db/migrations/`. Converter transações síncronas, SQL específico e busca sem acentos. Comparar a resposta de cada domínio com dados de teste equivalentes. Evitar gravar o mesmo dado nos dois bancos.
- [ ] Depois das conversas, completar o suporte a agentes e execuções (módulo 4). Incluir aprovações, rotinas e auditoria.
- [ ] Instalações novas iniciam direto no PostgreSQL. Antes de importar uma base do Tucano, suspender gravações e preservar o original. Conferir contagens, vínculos e permissões. Ensaiar a volta antes de liberar o novo banco. Manter [documentos](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/core/docs-db.ts#L94-L108), [wiki](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/core/wiki.ts#L330-L347) e [WhatsApp](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/core/whatsapp/store.ts#L90-L101) desativados até migrar ou isolar a persistência de cada um. São módulos com dados próprios.
- [ ] No modo servidor, substituir a [abertura automática do SQLite](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/core/index.ts#L138-L147) e desativar o carregamento de módulos legados. Substituir `backupNow`. Adaptar [as 4 operações de restauração de backup](../../src/shared/rpc.ts#L276-L279) para recusar o formato SQLite. Bloquear [a restauração automática](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/server/index.ts#L924-L925) dos arquivos antigos. Validar inicialização limpa sem `.db`, recusa do formato antigo fora do importador e falha explícita se o PostgreSQL estiver indisponível.

#### Como trocar o nome sem perder dados

| O que muda | Onde definir | O que verificar |
|---|---|---|
| Nome e ícone padrão do produto | Criar `config/product.json` com `displayName` e referências aos ícones. Usar a mesma fonte na web e na geração dos pacotes. | Textos em português e inglês recebem o nome por parâmetro. Mudar o nome dispensa editar componentes e traduções. |
| Marca da empresa | Cada servidor lê seu `BRAND_DIR`. Definir quais campos substituem os padrões. | Ao trocar de empresa, descartar as substituições anteriores. A marca de um cliente nunca aparece em outro. |
| Identidade da instalação | Definir IDs próprios antes da primeira distribuição. Manter estáveis os IDs de pacote, os diretórios de dados e o serviço de credenciais. | Preservar links, sessões, formato de backup e canal de atualização. Manter esses valores independentes do nome visível e do nome do repositório. |

Revisar o uso do nome em [`src/main/index.ts`](../../src/main/index.ts) e [`src/main/migrate.ts`](../../src/main/migrate.ts). Separar `productName` de `appId` em [`package.json`](../../package.json). Se o repositório mudar de nome, atualizar `origin` e conferir os endereços de distribuição.

#### Instalação e recuperação

- [x] Criar `ops/new-client.ts` e `deploy/compose.yaml` com limites por instalação. Reutilizar `src/server/brand.ts`. O comando proposto `new-client <slug> --dry-run` valida domínio e marca. Ao instalar, gerar segredos fora do Git, configurar HTTPS e verificar a saúde dos serviços. Entregar a ativação inicial ao dono. Rodar 2 vezes deve preservar dados, identidade e chaves. **Feito** em 22/12/2026, ver [como usar](../new-client.md). O teste com Docker cria duas empresas lado a lado e confere isolamento, repetição, interrupção e reinício.
  - [x] Dar a cada instalação uma rede só dela com o proxy. O servidor de uma empresa não alcança o de outra, por nome nem por IP. Ver [como mover as antigas e quantas cabem por máquina](../new-client.md#https).
  - [ ] Validar numa VPS real, com domínio público e certificado do Let's Encrypt. Até aqui o HTTPS só foi testado com a autoridade interna do proxy.
  - [ ] Medir os limites de CPU e memória com várias instalações em uso. Os valores iniciais são estimativas.
  - [ ] Publicar a imagem do servidor com versão fixa. Hoje cada máquina constrói a sua a partir do repositório.
- [ ] Ler o manifesto do produto e aplicar os campos permitidos de `BRAND_DIR/brand.json`, `art/` e `legal/`. Validar nome, cores, ícones e suporte. Revisar termos, privacidade e fornecedores. Integrar a resolução da marca em `src/server/index.ts`, `src/server/people.ts`, `src/server/pair-http.ts` e React. Conferir convite, carregamento, erro e aba do navegador. Testar também o manifesto web, o e-mail, a tela Sobre e a troca de servidor.
- [x] Automatizar [backup lógico do PostgreSQL](https://www.postgresql.org/docs/18/app-pgdump.html) com `pg_dump -Fc`. Coordenar o mesmo ponto de recuperação dos arquivos, configurações e `server.key`. Cifrar e guardar cópias fora da VPS, com chaves protegidas separadamente. Recriar papéis e testar `pg_restore` em máquina limpa. Metas propostas de perda máxima de 24 h e recuperação em 2 h. **Feito** em 22/12/2026, ver [como usar](../backup.md). O teste com Docker copia a instalação em uso, destrói e restaura em outra raiz da mesma máquina. As metas ainda não foram comprovadas.
  - [ ] Escolher o armazenamento fora da VPS e o programa de envio. Nos testes, o destino é uma pasta.
  - [ ] Ensaiar numa VPS real com volume de dados realista, medindo download, construção da imagem e troca de DNS contra a meta de 2 h.
  - [ ] Instalar os timers do systemd numa VPS e ligar o `status` ao monitoramento.
  - [ ] Decidir quem guarda a chave privada e onde fica a segunda cópia dela.
- [ ] **Backup operacional (6b).** Depois da integração web, desligar a instalação e restaurar a cópia cifrada. Repetir os [testes de acesso do módulo 6a](postgres-decision.md#o-que-libera-a-integração-web) com o registro de revogações mantido fora da VPS. Usar o mesmo aparelho que tinha acesso antes do desligamento. O teste automático cobre esse roteiro com chaves de sessão e uma pasta no lugar do armazenamento externo. Falta o ensaio com aparelho, VPS e armazenamento reais.
- [ ] Manter o computador do agente em `None` no piloto. Executar tarefas pesadas em ambiente separado, com limites de CPU e memória. Testar que o agente não alcança o banco, os segredos, a rede administrativa nem o socket Docker. Monitorar disco, filas e idade do backup. Acompanhar conexões e bloqueios do banco. Reservar CPU e memória para o chat, o banco e a mídia.
- [ ] **Aceite em `test/brand.test.ts` e homologação.** Usar 2 marcas simultâneas, recusar configuração inválida e medir o tempo e o custo da segunda instalação. Trocar apenas `displayName` e gerar outra versão. Conferir as telas em português e inglês, abrir o mesmo espaço com a sessão anterior e restaurar um backup. Preservar as marcas das empresas. Ensaiar a volta à versão anterior. Ativar telemetria, feedback e push somente por configuração explícita.
- [ ] Testar um agente pelo [endpoint compatível com OpenAI](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/core/engines/endpoint.ts), com credencial empresarial de teste, ferramenta sujeita a aprovação e limite de uso. Confirmar que convites, sessões e arquivos de uma instalação não abrem a outra.

### 3. Identidade, equipes e administração

- [ ] Em `src/server/identity.ts`, integrar um provedor [OpenID Connect](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability) do piloto, vincular por emissor e identificador da pessoa e exigir a autenticação da empresa. Antes de verificar o destinatário do convite, mostrar só a marca pública. Omitir pessoas, cargos, destinatário e agentes do HTML e do JSON. Reservar o QR para vincular aparelho após autenticação e o token do dono para ativação. Prever recuperação auditada.
  - [x] O dono conecta o provedor, e cada pessoa vincula a própria conta por emissor e identificador. Ver a [decisão](../adr/0014-entrada-pela-empresa.md). Faltam o convite aceito com essa conta, a exigência na instalação e o app de mesa.
- [x] Criar `src/core/teams.ts` e migrações aditivas em `db/migrations/` para equipes, vínculos, função local e concessões. Expor `effectiveAccess(personId)` com a origem de cada acesso e `canManageTeam(actorId, teamId)`. Integrar com `src/core/policy-people.ts`, `src/core/access-policy.ts`, `src/shared/rpc.ts` e `src/shared/rpc-shapes.ts`. Aplicar a mesma política a operações, eventos e buscas. Cobrir também arquivos, rotinas e chamadas de ferramentas. **Feito no servidor PostgreSQL** em 22/12/2026, ver [equipes](../postgres-teams.md). As regras ficaram em `src/shared/teams.ts` e `src/core/postgres/teams.ts`.
  - [x] Criar as telas de equipes e as frases do histórico da equipe. Ver [telas](../postgres-teams.md#telas).
  - [x] A restauração retira de novo saídas de equipe, gestores, concessões e equipes apagadas depois da cópia, pela lista de quem pode fazer o quê ([backup](../backup.md#who-gets-in-afterwards)).
- [ ] Em `src/renderer/src/components/People.tsx` e `src/renderer/src/components/leve/team/People.tsx`, mostrar convites e situação da conta. Exibir equipes, gestor e recursos. Incluir consumo e dispositivos. Informar o impacto da remoção e permitir transferir agentes e rotinas. Ao suspender, invalidar sessões, códigos e chaves MCP. Encerrar chamadas e desativar o push. Registrar quem fez o quê, quando e com qual resultado. Omitir o conteúdo privado. Revalidar os acessos ao reativar.
  - [x] Suspender e reativar contas em servidores PostgreSQL, na tela Pessoas e papéis, com o que acaba, o que fica e o registro no histórico. A restauração suspende de novo quem foi suspenso depois da cópia. Ver [suspensão](../postgres-suspension.md). Chaves MCP, push e chamadas ainda não existem nesses servidores.
- [ ] **Aceite em `test/teams.test.ts` e `test/identity.test.ts`.** Cobrir o exemplo Vendas/Operações, promoção indevida, convite encaminhado, suspensão e reativação. O exemplo Vendas/Operações e as tentativas de promoção estão em `test/postgres-teams.test.ts`. A suspensão e a reativação estão em `test/postgres-suspension.test.ts` e `test/postgres-suspension-ui.test.ts`. O restante continua aberto. Verificar também acesso indireto por agentes, memória, documentos e wiki. Desativar captura e consulta de conteúdo sensível até comprovar a separação.

### 4. Reuniões na web

- [ ] Criar `src/core/calls.ts` para estado e autorização, `src/server/voice.ts` para o contrato HTTP do serviço de voz e `src/renderer/src/components/calls/` para as telas. O navegador chama o servidor por RPC e recebe eventos por SSE. Áudio e vídeo seguem direto pro LiveKit. O servidor guarda os segredos e deriva empresa e identidade da sessão.
- [ ] Implementar `startCall(conversationId)`, `joinCall(callId)`, `leaveCall(callId)` e `endCall(callId)`. Usar [índice único parcial](https://www.postgresql.org/docs/18/indexes-partial.html) no PostgreSQL para permitir uma reunião ativa por conversa. Se duas pessoas iniciarem juntas, ambas entram na mesma sala. No [Tucano](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/src/shared/types.ts#L186-L205), um par humano é um canal com `pair: true`. `dm` liga uma pessoa a um agente. Checar conta ativa, `People.canSeeConversation`, direito de falar, conversa ativa e participantes a cada entrada e convite.
- [ ] Definir o contrato para consultar capacidades, criar sala e emitir credenciais de entrada. Autenticar os eventos de presença e processar cada evento uma única vez. Manter o chat disponível durante falhas de mídia.
- [ ] **Recuperação de salas.** Após reinício ou perda de eventos, reconciliar as salas no PostgreSQL com as do LiveKit. Testar remoção de participante antes e depois da recuperação. Confirmar pelo estado real da mídia que o acesso terminou.
- [ ] Oferecer prévia de câmera e microfone. Permitir atender ou recusar e registrar chamadas perdidas. Mostrar o cartão no canal e a lista de participantes. Permitir levantar a mão e compartilhar a tela. Testar os prazos iniciais de 45 s para atender, 2 min para reconectar após queda e 5 min de inatividade com uma pessoa sozinha.
- [ ] Qualquer participante pode sair. Só dono ou administrador presente e com acesso à conversa pode silenciar outra pessoa, expulsá-la ou encerrar para todos. A expulsão bloqueia a volta àquela reunião. Testar que ser gestor de equipe não confere moderação global.
- [ ] **Condição de lançamento.** Usar [credenciais de curta duração](https://docs.livekit.io/frontends/reference/tokens-grants/#token-revocation) e verificar a autorização em toda conexão e reconexão de sinalização. Impedir rotas alternativas de sinalização que contornem essa verificação. Remover o participante assim que perder o acesso. Negar entrada se a verificação falhar. Se não houver confirmação da remoção, encerrar a sala e bloquear a liberação.
- [ ] **Aceite em `test/calls.test.ts` e navegadores reais.** Duas pessoas fazem uma reunião privada em vídeo e compartilham tela. Uma terceira, mesmo administradora, fica sem acesso à sala, aos participantes e aos eventos. Suspender ou remover corta o áudio e o vídeo. Tentar voltar com o token original ainda válido e com um token renovado antes da remoção. Bloquear o lançamento se qualquer tentativa devolver acesso à mídia. Testar microfone negado, perda de Wi-Fi, WSS permitido pela política de conteúdo e [TURN/TLS](https://docs.livekit.io/transport/self-hosting/deployment/) com UDP bloqueado. Sem gravação, transcrição ou agente no piloto inicial.

### 5. Piloto web após aprovação das etapas 2 a 4

- [ ] Testar por 10 dias úteis com 2 equipes. Medir o tempo de entrada de uma pessoa, troca de equipe, início de reunião e desligamento. Registrar onde a equipe precisou de ajuda técnica. Comparar o custo por empresa de infraestrutura, mídia, modelos e suporte.
- [ ] Repetir 3 reuniões de 30 min com 12 pessoas, vídeo, uma tela compartilhada e uma tarefa pesada de agente em paralelo. Medir CPU, perda de pacotes e tempo até o primeiro áudio. Meta proposta de até 5 s em 95% das entradas, sem reinício da sala nem recusa de mensagens por sobrecarga.
- [ ] **Liberar o primeiro cliente web** após os testes acima e o ensaio de restauração. Exigir zero falhas de autorização, custos aceitos e todas as tarefas essenciais concluídas na web. Se os apps forem requisito do cliente, aguardar a etapa 6. Manter o histórico antigo disponível no sistema original. Qualquer migração de dados precisa de ensaio próprio com permissões e contagens reconciliadas.

### 6. Aplicativos e agentes em reunião depois do piloto web

- [ ] **Desktop.** Avaliar Tauri com Rust depois do piloto web. Comparar o protótipo com o Electron do Tucano, ambos conectados ao mesmo servidor e exibindo a mesma interface React. Medir tempo de abertura, memória e CPU em repouso e em reunião. Só substituir o Electron se houver ganho mensurável e se áudio, vídeo e compartilhamento de tela funcionarem nos [motores web de macOS, Windows e Linux](https://v2.tauri.app/reference/webview-versions/).
- [ ] No cliente remoto, separar sessões por empresa e evitar iniciar o núcleo SQLite local. Validar as consequências para uso offline e empréstimo do computador aos agentes. Se usar Electron, adaptar `src/main/servers.ts` para liberar câmera e tela só na janela autorizada, sob ação do usuário. Bloquear em miniapps. Assinar o instalador e validar o canal de atualização próprio. Repetir o teste de troca de nome com dados e credenciais existentes. Confirmar que o mesmo dispositivo continua pareado.
- [ ] Separar o nome visível dos IDs de pacote em [`mobile/ios/project.yml`](../../mobile/ios/project.yml) e [`mobile/android/app.json`](../../mobile/android/app.json). Preparar os apps [iOS SwiftUI e Android Expo](https://github.com/eduwxyz/tucano/blob/a0f01739dba9530f9521e52edf3140db554cee04/mobile/README.md). Integrar os SDKs de mídia de cada plataforma, [Universal Links](https://developer.apple.com/documentation/xcode/supporting-associated-domains) e [App Links](https://developer.android.com/training/app-links/add-applinks). Testar QR, convite e câmera. Trocar de rede e de saída de áudio durante a chamada. Colocar o app em segundo plano e voltar pelo toque na notificação.
- [ ] Conectar `src/core/push.ts`, `mobile/ios/Tucano/Push.swift` e `mobile/android/src/core/Push.ts` a um serviço de notificações. Implementar o contrato de registro e entrega para APNs e FCM, trocar o tópico Apple e autenticar cada instalação. Manter chaves só nesse serviço e enviar aviso genérico. Em dois servidores no mesmo aparelho, o toque abre a empresa certa e o desligamento de uma preserva a outra.
- [ ] **Agentes em reunião, entrega separada.** Pedir autorização visível antes de iniciar a escuta. Definir quem responde e que contexto os participantes podem compartilhar. Permitir que o agente responda, crie uma tarefa e publique a mensagem no canal com confirmação. Encerrar a escuta ao sair o último agente. Validar custos e retenção antes de liberar atas. Gravação continua fora do escopo.

## Como verificar cada entrega

Começar pelo teste que reproduz o problema. Implementar a menor mudança e rodar a regressão. Pedir uma revisão independente. Usar Node.js 24 e executar na raiz do repositório.

```sh
npm ci
npm run typecheck
npm run build
npm test
```

Usar PostgreSQL descartável nos testes de integração. Rodar a suíte do serviço de voz e repetir as reuniões em navegadores reais. Em cada app, rodar os testes da plataforma e instalar a atualização sobre a versão anterior.

**Referência inicial.** No Tucano 0.7.1, os 137 testes dos 10 arquivos abaixo passaram com Node.js 24. Esse recorte cobre a base antes das mudanças. A migração, as reuniões e o isolamento entre empresas ainda precisam de validação.

```sh
npx vitest run \
  test/people-roles.test.ts \
  test/person-access.test.ts \
  test/server-people.test.ts \
  test/pair.test.ts \
  test/push.test.ts \
  test/servers.test.ts \
  test/closed-channels-privacy.test.ts \
  test/invite-flow-core.test.ts \
  test/endpoint-engine.test.ts \
  test/closed-channels-core.test.ts \
  --maxWorkers=2
```
