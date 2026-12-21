# Funções do Tucano no servidor PostgreSQL

O navegador e o desktop usam [um servidor por instalação](../adr/0005-nucleo-unico.md). O código do núcleo local ajuda a verificar as regras de cada recurso nos testes. O build recusa esse núcleo e o SQLite nos dois executáveis.

## Como conferir o que falta

O [inventário](../../test/fixtures/tucano-rpc.json) agrupa os 320 métodos do [contrato do Tucano em a8668be4](https://github.com/eduwxyz/tucano/blob/a8668be46ceb60b83008d41f815def852c93e677/src/shared/rpc.ts) por área. O [teste do contrato](../../test/postgres-rpc-parity.test.ts) compara a lista com os métodos declarados pelo fork. O [teste HTTP](../../test/postgres-web-chat.test.ts) confere os nomes anunciados por padrão e a recusa de chamadas diretas ao WhatsApp. O [teste com o conector simulado](../../test/postgres-web-whatsapp.test.ts) verifica os métodos adicionais com as sessões configuradas.

| Grupo | Contagem | O que verificar |
| --- | ---: | --- |
| Mesmo nome por padrão | 115 | Confira os casos de uso. Por exemplo, `decideApproval` só atende à proposta de criar um canal fechado. |
| Mesmo nome com WhatsApp configurado | 9 | O servidor só anuncia esses métodos com `TUCANO_WHATSAPP_SESSIONS` e o [conector configurado](../postgres-whatsapp.md). |
| Outro nome ou cobertura parcial | 6 | `retryAgentReply` e `continueAgentReply` usam o id da tentativa. `saveAgent` se divide em criação e edição. Convites usam `invitePerson` e `openInvites`. De `updateSettings`, apenas o tema está mapeado para `setMyTheme`. |
| Sem correspondência RPC mapeada | 190 | Verifique se o cliente resolve a ação por outro caminho, como o download autenticado de anexos por HTTP. |
| Exclusivos do fork | 19 | Incluem os substitutos acima, a gestão de papéis personalizados e o envio de uma nova versão de arquivo. Ficam fora dos 320. |

A contagem mede nomes. Uma função pode usar vários métodos, e um método pode atender a só parte do que a tela oferece no Tucano. Por isso, só considere uma função pronta depois de testar a operação completa.

## Ordem de trabalho

1. **Conversas e equipe.** O dono e os administradores podem [escolher agentes e canais abertos](../postgres-member-access.md) por membro ou convite. Quem sai por vontade própria [apaga seus dados privados](../postgres-person-exit.md). O dono pode fazer o mesmo para quem já foi removido. O servidor permite editar nome e assunto do canal, nome, descrição e [foto do perfil](../postgres-administration.md#your-picture). Em canais de equipe, o agente responde na thread de quem o chamou. Quem trabalha sozinho ou conversa em particular com um agente pode [escolher onde receber a resposta](../postgres-channels.md#where-agents-answer). Quem cuida de um canal fechado já pode [passá-lo a outra pessoa](../postgres-channels.md#handing-a-closed-channel-on). Também dá para sair, guardar e recuperar o canal e escolher os agentes fixos. Cada pessoa pode [consultar e desconectar seus aparelhos](../postgres-devices.md).
2. **Agentes e decisões.** Os administradores gerenciam as [habilidades da equipe](../postgres-skills.md). Os agentes podem consultar as receitas atribuídas a eles. Quem gerencia agentes pode arquivá-los e restaurá-los sem perder as conversas. Quem pediu uma resposta pode [interrompê-la](../postgres-agents.md#stopping-a-reply) enquanto ainda lê a conversa. O método `cancelAgentReply` usa o id da resposta. O `stopRun` do Tucano usa o id da mensagem e continua sem equivalente completo. Na conversa privada, o agente pode [pedir até quatro decisões no mesmo cartão](../postgres-agents.md#questions-in-a-dm). A resposta ou recusa retoma a conversa pelo envio comum. A [caixa de entrada](../postgres-agents.md#inbox) mostra perguntas, propostas de ferramentas e documentos pendentes. Faltam outras ferramentas e orçamentos de uso. Preserve uma única gravação para mensagem, recibo, anexos e pedido ao agente. Hoje há [uma ferramenta com aprovação e compartilhamento opcional de arquivos](../postgres-agents.md).
3. **Trabalho compartilhado.** O [Quadro](../postgres-tasks.md) permite iniciar tarefas pessoais em conversa privada ou no canal escolhido. A área Conhecimento reúne [pastas pessoais e de equipe com versões](../postgres-documents.md), [wiki da equipe](../postgres-wiki.md) e [memórias da pessoa](../postgres-private-context.md). Conversas privadas têm resumo próprio. O [resumo do canal](../postgres-channel-summaries.md) respeita o histórico visível a cada pessoa. Quem pode editar uma conversa pode salvar [resumos de threads](../postgres-thread-summaries.md) dentro dela. O Quadro acompanha os pedidos feitos em canais. Em pastas com aprovação, o dono ou um administrador decide sobre a versão que leu. Os agentes podem [consultar a wiki e os documentos autorizados](../postgres-agents.md#reading-the-wiki-and-documents). Cada pessoa pode [guardar anexos e perguntar sobre arquivos](../postgres-documents.md#saving-a-chat-attachment) com confirmação a cada pedido. A [Chegada](../postgres-documents.md#private-arrivals-and-reminders) guarda o arquivo na pasta pessoal e oferece análise opcional e lembretes privados. A wiki recebe fontes, propõe alterações quando um administrador pede e verifica links. A geração do resumo do canal usa até 12 mensagens recentes.
4. **Integrações e operação.** No WhatsApp, só o dono e os administradores podem vincular um aparelho por QR ou código, escolher as conversas individuais com permissão de leitura por agente e solicitar o histórico. O servidor guarda as mensagens autorizadas sem repassá-las à IA. A Cloud API, o envio de mensagens e as respostas dos agentes ficam fora desta etapa. As [rotinas por horário](../postgres-routines.md) já funcionam em conversa privada e canal. Os [relatórios](../postgres-reports.md) mostram as tentativas e o uso do serviço nas conversas que a administração pode ler. Cubra gatilhos externos, conectores, cofre, modelos, voz, notificações em dispositivos móveis, loja e recuperação. Identifique as ações que precisam do computador da pessoa antes de oferecer os controles no navegador.

## Critério por função

Registre o comportamento atual em teste, incluindo erros, e compare a mesma ação no novo servidor. Confira quem pode executar e ler o resultado. Em uma operação com escrita, teste a falha antes do commit, a repetição depois de uma resposta perdida e a ordem dos eventos. Verifique duas instalações, uma sessão que perdeu acesso, a reabertura dos clientes e a persistência após reiniciar o servidor. Atualize o inventário e o guia da função com os limites que restarem.

Rode os testes com dados fictícios. A primeira linha independe do banco. A última exige Docker e o Chromium do Playwright.

```sh
npx --no-install vitest run test/postgres-rpc-parity.test.ts
npm run build
POSTGRES_PROOF=1 POSTGRES_WEB_OPENING=1 npx --no-install vitest run test/postgres-web-chat.test.ts test/postgres-web-whatsapp.test.ts test/postgres-web-channels-ui.test.ts test/postgres-web-people-ui.test.ts test/postgres-web-agents-ui.test.ts test/postgres-web-board-ui.test.ts test/team-mentions.test.ts test/postgres-agents.test.ts --maxWorkers=1
```
