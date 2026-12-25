# Quem pode consultar a wiki e os documentos em uma resposta

**Decisão de 20/12/2026.** O [servidor único](0005-nucleo-unico.md) controla as leituras dos agentes.

Um arquivo em revisão pode ter duas versões com públicos diferentes. Se uma busca procurar palavras no texto em revisão e o agente receber só a versão aprovada, o resultado da busca ainda revela que o texto novo contém aquelas palavras. A mesma distinção vale para as versões pessoais de um arquivo que passou para uma pasta da equipe.

## Acesso

A instalação começa com a leitura da wiki desligada para os agentes. O responsável habilita a leitura por agente. Uma pasta da equipe precisa de uma concessão de leitura para aquele agente ou para todos os agentes. A concessão segue a herança da pasta. Por enquanto o servidor recusa concessões por setor.

Uma autorização do agente também exige que a pessoa veja a pasta. Em um canal o servidor verifica todos os leitores da resposta, inclusive quem não está conectado. Um canal sem leitores não autoriza nenhuma consulta. Uma pasta pessoal só entra em uma conversa privada da própria pessoa com o agente e exige consentimento para aquele pedido.

**Rotinas, desde 25/12/2026.** Uma rotina consulta sozinha as mesmas fontes, pelas mesmas regras, sem pasta pessoal, nota nem memória. Uma rotina de canal tem duas pessoas: quem salvou por último escreveu o pedido, e quem clica em Rodar agora é por quem ela roda. O que ela lê precisa estar ao alcance das duas, senão alguém escreveria um pedido para ler o que só a outra tem. No canal, quem roda já está entre os leitores. Quem escreveu pode ter saído, e aí a rotina não consulta nada até alguém revisar e salvar de novo. O pedido de uma rotina continua sendo só leitura: ninguém está ali para aprovar uma escrita.

Antes de pesquisar, selecione a versão que o agente pode ler. Quando há um rascunho ou uma revisão pendente, o agente pode usar a última versão oficial. Se não há versão oficial, omita o arquivo. Se a versão autorizada está no histórico, use seu texto e seu resumo para todas as operações. Nunca recupere uma revisão marcada como pessoal no histórico de um documento da equipe.

## Execução

Uma chamada estruturada pode buscar texto ou listar itens. O modelo pode pedir [várias consultas na mesma rodada](../postgres-agents.md#several-lookups-at-once), e cada uma conta nos [limites da resposta](../postgres-agents.md#limits-of-an-answer-that-looks-things-up). O servidor faz uma depois da outra, na mesma transação e com o mesmo acesso. Cada consulta lista até 16 arquivos ou páginas e a leitura de um texto traz até 8.000 caracteres. As chamadas compartilham o prazo da resposta. O modelo recebe apenas as operações autorizadas para aquela conversa. O modelo não escolhe a pessoa, o público ou a versão.

O servidor relê o público, as concessões e as versões antes de cada envio ao provedor e antes de publicar. Ele confere cada página, pasta ou versão consultada, sem repetir as buscas. Se uma fonte mudar ou o acesso deixar de valer, descarta a resposta. A exceção é a página da wiki que só foi editada: ele descarta o que o agente leu e [refaz a resposta uma vez](../postgres-agents.md#a-page-edited-meanwhile), com a versão atual. Um item novo fora do resultado original não interrompe o pedido. O cliente não recebe o nome de uma fonte inacessível. O servidor mantém o conteúdo das consultas apenas durante o pedido e descarta respostas que chegam depois do cancelamento. Por isso o texto de uma resposta só aparece [enquanto é escrito](../postgres-agents.md#an-answer-while-it-is-written) quando o agente ainda não consultou nada.

Depois de uma consulta, o agente não propõe nenhuma escrita: o texto consultado pode ter sido posto ali por alguém para pedir uma. **Exceção de 25/12/2026:** uma resposta que só consultou a wiki ainda pode [propor uma página dela](../postgres-agents.md#a-page-of-the-wiki). Sem isso, o agente não conseguiria mudar uma página, porque precisa ler antes. O risco é menor que nas outras fontes: toda a equipe já lê a wiki e escreve nela, e o que sai do agente fica na própria wiki. Quem pediu vê no cartão o texto exato e só então aprova. Consultar qualquer outra fonte na mesma resposta tira a oferta, para que o texto de um documento, de uma nota pessoal ou de um serviço não vire página para todos. A regra vale para o que o agente consulta. O que ele já recebe ao começar (a conversa, os arquivos dela, as notas pessoais enviadas com o pedido e o que ele guardou) continua no pedido, e uma página da wiki poderia tentar levar isso para uma proposta. A barreira aí é o cartão: ele mostra cada palavra e avisa que toda a equipe lê a wiki.

Revogar a permissão impede novas consultas. O provedor pode já ter recebido texto e a resposta já publicada segue as regras de histórico da conversa. Antes de abrir um canal ou mudar seu público, trate explicitamente o acesso ao histórico anterior.

A [restauração de teste](../postgres-restore.md) desliga a leitura dos agentes na wiki e nas pastas da equipe. O registro de revogações cobre saídas de canais e não informa quais concessões de leitura foram retiradas depois da cópia. Essa decisão exige refazer as concessões válidas após restaurar. Reiniciar normalmente mantém as concessões.
