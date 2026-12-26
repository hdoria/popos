# Conectores remotos e o acesso de cada agente

**Decisão de 22/12/2026.** O dono e os administradores conectam serviços de fora, como GitHub, Linear ou um sistema da empresa. Cada agente recebe, por serviço, nenhum acesso, leitura ou leitura e escrita. O servidor fala com o serviço por MCP remoto, sobre HTTP. Nada roda como processo local.

O funcionamento está em [conectores](../postgres-connectors.md).

## A conexão é da instalação

Uma conexão vale para a empresa toda, não para quem a fez. Se essa pessoa sair, o conector continua. O que os agentes fizerem no serviço sai na conta usada para entrar, e a tela recomenda uma conta que tenha só o que eles precisam.

Uma conexão por pessoa daria a cada resposta os limites de quem perguntou. Também pediria uma entrada de cada pessoa em cada serviço e regras para canais, onde quem lê não é só quem perguntou. Pode vir depois, ao lado desta.

## O que dá acesso ao serviço

Token, credenciais OAuth e o aplicativo próprio da empresa ficam no banco, cifrados como as [chaves dos provedores de IA](0010-provedores-de-ia-e-chaves.md): AES-256-GCM, com uma chave derivada do `server.key`. A finalidade usada na derivação é outra. Os dados associados são a versão, o id da instalação e o id do conector. Um valor copiado para outra linha, outra instalação ou para a tabela de provedores não abre.

O servidor só guarda uma conexão depois que o serviço lista as ferramentas. Um erro diz o que houve nas palavras do servidor, nunca nas do serviço, que poderiam repetir o que foi enviado.

## Entrar na página do serviço

A entrada por OAuth usa a descoberta do MCP, PKCE e registro dinâmico quando o serviço oferece. Quando não oferece, a tela pede o aplicativo que a empresa criou lá.

- Quem autoriza a entrada precisa se identificar pelo mesmo endereço em que foi encontrado (RFC 8414), para um serviço não se passar por outro. Isso não impede que ele se identifique como ele mesmo e mande a pessoa à página de um terceiro. Nesse caso, o que barra é o emissor informado na volta (RFC 9207), quando essa página o informa.
- O aplicativo da empresa vale para o lugar onde foi digitado. Se o serviço passar a indicar outro, a tela pede o aplicativo de novo em vez de enviar o segredo.
- O `state` é aleatório, vale uma vez, por 10 minutos, e só para quem começou.
- O retorno é sempre `/connectors/callback` no endereço público do servidor (`TUCANO_URL`), nunca o endereço que veio no pedido.
- Quem começa no app desktop volta em um navegador onde pode não ter entrado. A página de volta oferece um link `popos://sign-in-return`, e o app termina com a chave dele. O servidor continua aceitando o `state` só de quem começou. Aceitar o `state` sem sessão deixaria alguém conectar a conta de outra pessoa que abrisse o link.
- Quando a pessoa volta, o servidor confere de novo se ela ainda administra a instalação.
- As entradas em andamento ficam só na memória. Se o servidor reiniciar, a pessoa começa de novo.
- Um token de renovação serve uma vez, então duas leituras ao mesmo tempo esperam a mesma renovação.

## A rede do servidor

O endereço vem de uma pessoa ou dos metadados de outro servidor. O servidor fica numa rede que não é deles.

- Só `https` para endereço público. Loopback, faixas privadas, redes do Docker, metadados de nuvem e faixas reservadas são recusados.
- O nome é resolvido uma vez. Todos os endereços da resposta são conferidos, e a conexão vai para o endereço conferido. Um DNS que muda entre a conferência e a conexão não adianta.
- Um redirecionamento só vale na mesma origem e passa pela mesma conferência.
- O servidor não usa proxy, que resolveria o nome de novo por conta própria.
- `TUCANO_CONNECTOR_INTERNAL_ORIGINS` libera origens internas, uma a uma. Só o operador do servidor a define. Metadados de nuvem continuam recusados mesmo ali, também quando escritos dentro de um endereço IPv6.
- Só um conector que está numa origem interna pode levar o servidor a outra. Um de fora não escolhe, pelos próprios metadados, em que porta interna bater.
- Um serviço pode fazer pedidos ao servidor durante a conversa. Cada conversa tem um limite de envios, no total e ao mesmo tempo, e passar dele encerra a conversa.

## Leitura e escrita

Uma ferramenta conta como leitura com um sinal claro: o serviço declara `readOnlyHint` e nada em contrário, ou o catálogo sabe que ela só lê. Todo o resto é escrita. O nome sozinho nunca faz uma ferramenta ser leitura, mas pode desmentir a declaração:

- `delete_issue` ou `send_email` contam como escrita mesmo com `readOnlyHint`. `get_merge_request` continua leitura, porque o verbo é de leitura.
- Uma ferramenta que executa o que receber também é escrita: SQL livre, um script, um pedido HTTP qualquer.

A lista de palavras não cobre todo nome possível. Uma ferramenta de nome neutro que declara errado ainda passa por leitura.

`destructiveHint` vence o catálogo. `readOnlyHint: false` não vence, porque o catálogo existe para o que o serviço declara mal. O caso atual é o `execute` do cve.now, que só faz consultas. Quem muda o catálogo confere de novo essas exceções.

A classificação é refeita cada vez que o servidor lê a lista. Uma ferramenta que era leitura e deixou de declarar isso passa a escrita.

O sinal vem do próprio serviço. Um serviço que mente ganha leituras que alteram coisas dele mesmo. Por isso conectar é decisão de administrador.

## Como um agente usa um serviço

O agente recebe três ferramentas fixas, iguais para qualquer serviço: `service_tools` lista, `service_read` lê e `service_propose` pede uma alteração. Os argumentos da ferramenta do serviço vão como texto JSON.

Expor cada ferramenta remota ao modelo daria a ele o esquema exato, mas os esquemas remotos usam recursos que o formato estrito de alguns provedores recusa, e um serviço pode ter centenas. Com três fixas, o pedido tem tamanho previsível e funciona com todos os provedores. O custo é uma rodada para procurar a ferramenta. O servidor confere que os argumentos são um objeto JSON e trazem os campos obrigatórios. O resto quem valida é o serviço. Um número inteiro grande demais para chegar como foi escrito é recusado, e o modelo ouve que deve mandá-lo como texto. Quando os argumentos de uma ferramenta não cabem no limite, a lista diz que eles ficaram de fora.

**Leitura roda durante a resposta.** Antes de cada uma, o servidor pede a lista de novo. Se a ferramenta sumiu ou deixou de ser só leitura, não chama.

**Alteração nunca roda durante a resposta.** Ela vira um pedido com o serviço, a ferramenta e os argumentos exatos na tela, para quem fez a pergunta. Só essa pessoa decide, em até 24 horas. Caracteres invisíveis, em branco que não parecem espaço ou que invertem o texto aparecem pelo código. A exceção é um único seletor de imagem logo depois de um emoji. O que foi mostrado é o que vai, uma vez. "Sempre permitir" continua fora.

Na execução o servidor confere tudo outra vez: a pessoa, a conversa, o agente, o acesso e uma impressão digital da ferramenta, com nome, descrição, esquema e classificação. Se a ferramenta mudou, o pedido termina sem rodar.

O pedido também vale só para a entrada que existia quando foi feito. Quando alguém entra de novo no serviço, os pedidos que esperavam terminam, e o cartão diz por quê: a conta pode ser outra. A renovação automática do token mantém a conta e não encerra nada. O servidor compara só o horário da entrada, nunca o segredo.

**Resultado incerto não se repete.** Depois que a chamada sai, tempo esgotado, conexão caída, erro 5xx ou parada do servidor deixam o pedido como "Resultado desconhecido". A pessoa confere no serviço. Um erro do próprio serviço também: ele não diz o que aconteceu antes. Só conta como falha o que não chegou a sair, o que o serviço respondeu que não aceitou (um HTTP 4xx que não seja 408 nem 429, ou os erros do JSON-RPC para pedido, método ou parâmetros inválidos) e o que a ferramenta respondeu como erro.

## Rodadas e tempo

As consultas de uma resposta, à equipe ou a um serviço, seguem os [limites da resposta](../postgres-agents.md#limits-of-an-answer-that-looks-things-up), e há sempre mais uma rodada para responder. Procurar, ler, ler um detalhe e propor já são quatro.

| Limite                                           | Valor            |
| ------------------------------------------------ | ---------------- |
| Uma chamada ao provedor de IA                    | 45 s             |
| Uma leitura no serviço, com a lista              | 20 s             |
| Execução aprovada                                | 45 s             |
| Argumentos de uma leitura                        | 2.000 caracteres |
| Argumentos de um pedido                          | 8.000 caracteres |
| O que o serviço disse, por rodada, para o modelo | 8.000 caracteres |

Resposta que não consulta nada continua com 45 segundos no total. Nada é reenviado, e cada rodada tem o seu recibo.

## Texto do serviço e vazamento

O que o serviço diz vai ao modelo marcado como dado, cortado no limite e sem os segredos da conexão. Não muda permissão nem aprova nada. Mesmo assim, um texto malicioso pode convencer o modelo a pôr dado privado nos argumentos de outra leitura, que roda sem ninguém olhar.

A regra é **uma fonte por resposta**:

- Depois de ler um serviço, a resposta só lê esse mesmo serviço. Outro serviço, a wiki, os documentos, as notas e as conversas antigas ficam fora.
- Depois de ler algo da equipe, a resposta não lê serviço nenhum. Rodar código no [computador dos agentes](0016-computador-dos-agentes.md#numa-resposta) conta como fonte da equipe.
- As [páginas da web](0018-paginas-da-web.md#o-texto-é-dado-nunca-ordem) são mais uma fonte, separada das outras duas. [Pesquisar na web](0018-paginas-da-web.md#pesquisar) conta como a mesma, e só acontece antes de qualquer consulta.
- Quando o modelo pede várias consultas na mesma rodada, a primeira define a fonte. As que pedem outra não são feitas, e o modelo recebe o motivo.
- Uma rodada que leva as notas pessoais ou o resumo da conversa não oferece `service_read`, e o servidor recusa se ela vier mesmo assim. Os dois saem do pedido assim que um serviço entra na resposta, o que acontece quando o modelo procura a ferramenta. Os caminhos das pastas em que [um documento pode entrar](../postgres-agents.md#a-document) não vão em nenhuma rodada de uma resposta que tem um serviço, e a resposta que os levou não lê nenhum. `service_tools` consulta só o banco: nada do que o modelo escreve ali vai ao serviço.
- Criar canal e fazer perguntas também saem.
- Um pedido de alteração pode vir depois de qualquer leitura, porque a pessoa lê os argumentos antes. O cartão avisa quando uma resposta da conversa, também a que fez o pedido, pode ter lido uma imagem ou um PDF enviados com a mensagem, um arquivo de Documentos, o que um serviço respondeu ou uma página da web, ou [rodado código](0016-computador-dos-agentes.md#numa-resposta): o que está escrito ali pode mudar o pedido. A frase é uma só, qualquer que seja a leitura. O aviso não impede nada, continua no cartão depois da decisão, vai para o histórico da equipe sem dizer o que foi lido, e vale para a conversa toda, porque o que foi lido também chega por um resumo ou por uma resposta no meio do caminho.

Bloquear toda leitura depois da primeira seria mais seguro e tornaria o recurso quase inútil: procurar e depois abrir é o uso comum. Pedir aprovação para cada leitura faria a pessoa aprovar sem ler.

Fica aceito um risco limitado. Os argumentos de uma leitura podem levar trechos da conversa, dos arquivos enviados com a mensagem ou do que o próprio serviço disse, até 2.000 caracteres, para um serviço que um administrador conectou e liberou para aquele agente. O histórico mostra que a leitura aconteceu.

Também fica aceito o que o modelo leva de uma rodada para a seguinte. Na primeira ele viu as notas, e duas coisas dele continuam no pedido depois que elas saem: as palavras com que procurou uma ferramenta, até 200 caracteres, e o raciocínio que alguns provedores devolvem. Ele pode repetir dali um trecho das notas numa leitura.

### O que conta como leitura no aviso

**Decisão de 26/12/2026** ([tarefa 540](https://github.com/hdoria/popos/issues/540)). Conta o que pode trazer palavras de fora da equipe:

- **Um arquivo de Documentos.** Qualquer pessoa pode guardar ali um PDF que recebeu. Listar e buscar também contam, porque mostram o nome, o resumo e trechos do arquivo.
- **O que um serviço respondeu**, inclusive o mesmo que vai receber a mudança: quem escreveu um chamado pode ter escrito nele o que o agente deve pedir. Ver quais ferramentas o serviço tem não conta. Essa lista vem antes de quase todo pedido, e quem conectou o serviço foi um administrador.

**A wiki da equipe não conta.** Alguém da equipe escreveu cada página ou aprovou a mudança, e o histórico guarda quem foi. O texto importado de um link ou de um arquivo fica nas fontes, que os agentes não leem. Uma página ainda pode repetir algo de fora que a pessoa colou ou aprovou, e esse risco fica aceito.

O outro motivo é a frequência, porque um aviso que aparece sempre deixa de ser lido. Em onze conversas comuns, rodadas num teste com o banco, o aviso apareceu assim:

| O que conta                                   | Conversas com aviso |
| --------------------------------------------- | ------------------- |
| Imagem, PDF enviado e página da web, como era | 2 de 11             |
| Mais Documentos e serviços                    | 6 de 11             |
| Mais a wiki                                   | 8 de 11             |

Com a wiki, só três ficariam sem aviso: o pedido direto, o que só procura a ferramenta e o que vem depois de uma conversa sem consulta. As onze foram escolhidas para cobrir cada tipo de leitura, então os números comparam as regras e não dizem quantos pedidos reais terão o aviso. Ele será comum para quem pede ao agente que leia um chamado e depois o altere. Como vale para a conversa toda, numa conversa particular ele também continua nos pedidos seguintes.

**Uma receita também não conta.** Ela é uma instrução que alguém da equipe escreveu ou importou e ativou para os agentes seguirem.

## Canais

A resposta num canal é lida por todos ali. Os serviços só entram se todos os que leem o canal veem o agente, a mesma regra das receitas. Só quem pediu vê o pedido de alteração e decide. A nota no canal não diz o serviço nem a ferramenta.

Uma nova tentativa de uma resposta não usa serviços, porque poderia repetir uma leitura com permissões de outro momento.

## Rotinas

**Desde 25/12/2026, uma rotina lê serviços sozinha.** Antes ela não usava nenhum, porque não há quem peça na hora. A [tarefa 155](https://github.com/hdoria/popos/issues/155) pede essa leitura: sem ela, uma rotina como "resuma os chamados abertos toda segunda" não funciona. Agora quem salvou a rotina responde pelo pedido, e o servidor confere essa pessoa a cada execução.

- **Só leitura.** Mesmo que o agente possa escrever no serviço, a rotina não recebe `service_propose`, e o servidor recusa se ela vier mesmo assim. Nenhum pedido fica esperando: ninguém está ali para ler os argumentos.
- **Duas pessoas.** Numa rotina de canal, quem salvou por último escreveu o pedido, e quem clica em Rodar agora é por quem ela roda. As duas precisam ter acesso, como na [leitura da wiki e das pastas](0006-leitura-pelos-agentes.md#acesso). Se quem escreveu não pode mais rodar a rotina, nenhum serviço é oferecido nem lido, e o que já foi lido não é publicado. Desligar a rotina, mudar o pedido, o agente ou o canal, ou outra pessoa salvá-la [encerra a execução em curso](../postgres-routines.md#changed-while-it-runs): ela não lê mais nada, não publica e não pode ser tentada de novo. Assim ninguém passa a responder por um pedido que não escreveu.
- **Uma execução não herda o acesso nem as leituras de outra.** O acesso é lido de novo em cada uma, antes de cada leitura e antes de publicar.
- **O resto é igual a qualquer resposta:** uma fonte, os mesmos limites e, num canal, só enquanto todos os que o leem veem o agente.

Fica o risco descrito em [texto do serviço e vazamento](#texto-do-serviço-e-vazamento), com uma diferença: a rotina se repete sem ninguém olhando. Um texto malicioso num chamado pode agir de dois jeitos:

- **Nas leituras seguintes da mesma execução.** Ele pode convencer o modelo a pôr nos argumentos, para o mesmo serviço, parte do que a execução recebeu: as instruções do agente, o pedido da rotina, o que o serviço já respondeu e, num canal, as mensagens recentes que quem a roda pode ler. O limite de 2.000 caracteres é de cada leitura. Uma execução faz até 12, então podem sair perto de 24.000.
- **Na mensagem publicada.** Ele influencia o que o agente escreve, com os links que estiverem ali, e quem lê pode não saber de onde aquilo veio.

**O que uma execução publica não vai para a seguinte.** A resposta sai numa conversa embaixo do pedido da rotina, e do canal só são levadas as mensagens de fora dessas conversas. Numa conversa particular, a rotina não leva mensagem anterior nenhuma, nem as notas ou o resumo. A execução seguinte também não acha aquela conversa: a [busca](../postgres-agents.md#looking-up-an-earlier-thread) só encontra as que uma pessoa abriu.

**Um serviço que marca errado uma ferramenta** como só leitura [já ganhava leituras que alteram coisas dele mesmo](#leitura-e-escrita). Agora elas também rodam numa rotina, a cada horário, sem ninguém olhando. Conectar o serviço e dar o acesso continuam sendo decisões de quem administra.

## Perda de acesso

Primeiro o servidor abre a conexão com o serviço, porque procurar o endereço e conectar podem demorar. Depois uma transação relê a pessoa, a conversa, o agente e o acesso, com a mesma trava que uma mudança de acesso espera, e entrega a chamada à conexão antes de soltar a trava. Depois que uma retirada de acesso é gravada, nenhuma chamada é entregue. A resposta é esperada fora da transação. A resposta confere de novo antes de cada rodada e antes de ser publicada.

O pedido guarda quando o agente recebeu o acesso. Tirar e devolver o acesso encerra o que estava pendente ou em andamento. Uma chamada entregue logo antes pode ainda estar a caminho, e não volta.

## O histórico

Cada leitura que saiu e cada decisão ficam no histórico da equipe, com quem pediu, o agente, o serviço, a ferramenta e o resultado. Numa rotina ninguém pediu na hora: a entrada diz que foi uma rotina, no nome da pessoa por quem ela rodou. Argumentos e respostas não entram. O dono e os administradores veem que alguém usou um serviço numa conversa particular, mas não o que foi dito. Os argumentos de um pedido ficam no banco, junto dele, e só quem pediu os lê.

## Depois de restaurar um backup

Os conectores voltam "Aguardando conferência", e nenhum agente tem acesso até um administrador conferir e dar de novo. O acesso pode ter sido retirado depois da cópia, e o registro de revogações não guarda isso. É a mesma regra da [leitura da wiki e das pastas](0006-leitura-pelos-agentes.md).

## O que foi descartado

- **Processos locais (stdio).** Rodariam código de terceiros dentro do servidor da empresa. Pedem isolamento e uma decisão própria.
- **Liberar rede interna pela tela.** Um administrador da empresa não é o operador do servidor.
- **Reaproveitar o núcleo local.** Ele guarda em SQLite e segura conexões abertas com processos. O servidor usa o mesmo catálogo e as mesmas regras de classificação, com outro cliente.
- **Manter a sessão MCP aberta.** Cada uso abre e fecha a sua. Custa uma ida a mais e não deixa estado que sobreviva a uma perda de acesso.
- **Repetir um pedido sem resposta.** Ele pode ter acontecido.
- **Expor cada ferramenta remota ao modelo.** Os motivos estão em [como um agente usa um serviço](#como-um-agente-usa-um-serviço).

## Consequências

- Quem tem o dump e o `server.key` lê os tokens. O [backup](../backup.md) já trata os dois como o mesmo segredo.
- Cada pergunta que usa um serviço gasta mais chamadas ao provedor de IA, até sete.
- Uma pergunta que cruza dois serviços, ou um serviço e a wiki, precisa de duas mensagens. A segunda leva a resposta da primeira como conversa.
- Google, Slack e Figma pedem um aplicativo da empresa. Conectar leva alguns minutos e, no Figma, depende de aprovação deles.
- Um Gmail conectado é uma caixa só, para todos os agentes que tiverem acesso. Serve para uma caixa da equipe, não para a de cada pessoa.
- A lista de serviços do catálogo está no código e pede uma versão nova para mudar.
