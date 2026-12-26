# Páginas da web numa resposta

**Decisão de 25/12/2026.** Um agente abre a página ou o PDF público cujo endereço a pessoa escreveu na mensagem que o chamou, lê o texto e responde com ele. Vem desligado. Só o dono e os administradores ligam, agente por agente.

**Emenda do mesmo dia.** Com outro interruptor e a chave que a própria instalação puser, ele também [pesquisa na web](#pesquisar), na resposta a uma mensagem enviada com a busca ligada.

O código está em `src/core/postgres/web-use.ts` e, para a busca, em `src/core/postgres/web-search.ts`, e a página é lida pelo mesmo leitor dos [links da wiki](../postgres-wiki-sources.md#links-públicos).

## O perigo é o endereço

Abrir uma página é também mandar algo para fora. Tudo o que um pedido leva a um site está no endereço dele. Um texto malicioso, numa página ou num documento, pode pedir ao agente que abra `https://site.example/?nota=` seguido do que ele sabe da conversa. O site só precisa registrar a visita.

Por isso **o modelo nunca escreve o endereço que sai**. Ele diz qual quer abrir. O servidor procura esse endereço entre os que a pessoa escreveu, lendo a mensagem de novo no banco, e pede o da pessoa. Se não for igual, nada sai, e o modelo ouve o motivo. Isso vale do mesmo jeito para o endereço montado, para o que mudou um parâmetro e para o que estava dentro de uma página já lida.

A comparação ignora o que não muda o pedido: maiúsculas no domínio, o que vem depois de `#` e a pontuação que a frase põe no fim. Um endereço escrito com `www.` e sem `https://` também vale.

**Cada endereço abre uma vez por resposta**, tenha a página vindo ou não, e abrir uma das formas dele fecha as outras (com e sem o ponto do fim da frase). Sem isso, uma página poderia pedir ao agente que repetisse o pedido tantas vezes, ou de tal forma, e quem cuida do site contaria.

## De qual mensagem

Só da **mensagem que chamou o agente**, escrita por quem fez o pedido.

| De onde vem o endereço | Abre | Por quê |
| --- | --- | --- |
| A mensagem que chamou o agente | Sim | É o que a pessoa pede agora, e ela escreveu |
| Outra mensagem da conversa, também da mesma pessoa | Não | O modelo escolheria entre todos os endereços do histórico, e cada escolha diz algo a um site. A pessoa manda de novo o que quer |
| Mensagem de outra pessoa | Não | Pode ser um link de uso único, ou de quem não quis que um servidor o abrisse |
| Resposta de um agente, página, wiki, documento, serviço | Não | Quem escreveu pode ser a página que tenta mandar algo para fora |
| Cartão de pergunta e tarefa enviada do quadro | Não | O texto sai em nome da pessoa, mas um agente pode ter escrito a opção ou a tarefa |
| Rotina | Não | Ninguém está ali para ver o que foi aberto, e o texto pode ter vindo de uma proposta |
| Nova tentativa e continuação | Não | Seguem a regra das outras consultas: não abrem nada de novo |

Se a mensagem tem vários endereços, o agente escolhe quais abrir, entre os **cinco primeiros**. Um endereço repetido do mesmo jeito conta uma vez. Um texto colado com endereços dentro conta como escrito por ela.

### O que a escolha ainda diz

Quais ele abre, e em que ordem, chega aos sites. Um e-mail colado com 76 links curtos, um para cada letra, já serviu para soletrar um número das anotações da pessoa, numa resposta só. Duas regras cortam isso:

- **A rodada que pode abrir uma página não leva as anotações do agente nem o resumo da conversa**, desde a primeira. E a resposta que já as levou, porque a web foi ligada no meio, não abre página nenhuma. É a regra do `service_read` nos [conectores](0011-conectores-remotos.md#texto-do-serviço-e-vazamento). O custo: a resposta a uma mensagem com endereço não conta com elas, e o agente é avisado para dizer isso se fizerem falta.
- **Só os cinco primeiros endereços abrem.** Cinco endereços dão 326 escolhas e ordens possíveis, pouco mais de 8 bits por resposta. Um endereço que termina com pontuação pode ser lido de até quatro jeitos, ou oito com sinais de Markdown no meio. Com um texto feito para isso, as escolhas chegam a uns 4,5 milhões, ou 22 bits: seis dígitos por resposta.

Sobra, então, um texto colado que convence o modelo a soletrar **o que está à vista na conversa e nas instruções do agente**, seis dígitos de cada vez, a quem controla os sites dos links. Não sai nada sem que a pessoa cole o texto e o mande ao agente, e o que saiu fica à mostra em "páginas consultadas" quando a página abre. O tempo entre um pedido e outro também é visível ao site, como em qualquer leitura.

A mensagem é lida como está na hora de abrir. Se a pessoa tirou o endereço ou apagou a mensagem, nada é aberto.

## A rede

Vale tudo o que já protege os links da wiki, também em cada redirecionamento: só HTTP e HTTPS na porta padrão, sem usuário nem senha, rede interna recusada pelo endereço para onde a conexão vai, até 5 MiB de HTML ou 20 MiB de PDF e 20 segundos, num [processo à parte](../postgres-wiki-sources.md#o-processo-que-lê), com memória contada, que não herda os segredos do servidor. Os [destinos permitidos](../postgres-destinations.md#when-it-is-checked) são conferidos antes de sair e em cada redirecionamento, pela lista de quando a página começa a ser baixada, e outra vez antes de o texto chegar ao agente, para todos os lugares por onde ela passou. O pedido é um GET sem cookie, chave ou login.

Para onde um redirecionamento levou é a palavra do site. O modelo só ouve que foi barrado. O domínio fica no histórico, para o administrador.

Os agentes abrem duas páginas por vez para cada pessoa, com fila, e isso não conta para o limite da wiki. O servidor inteiro [baixa uma página e abre uma página ou um arquivo por vez](../postgres-wiki-sources.md#o-processo-que-lê), e os outros esperam até 20 segundos, dentro do prazo da resposta. Depois disso o agente ouve que há leituras em andamento e pode pedir de novo. O lugar para baixar passa de uma pessoa para outra, então vários links parados de uma atrasam os das outras em no máximo um. A página é lida fora de transação, sem segurar conexão com o banco.

## O texto é dado, nunca ordem

Vai ao modelo marcado como texto de terceiros, com no máximo 12.000 caracteres. A marca não basta, porque um modelo pode obedecer mesmo assim. O que segura é o que a resposta ainda pode fazer.

A web conta como **uma fonte**, ao lado das que já existem ([conectores](0011-conectores-remotos.md#texto-do-serviço-e-vazamento)):

- Depois de ler uma página, a resposta só lê outras páginas da mesma mensagem. Serviços, wiki, documentos, receitas, notas, conversas antigas e o [computador dos agentes](0016-computador-dos-agentes.md#numa-resposta) ficam fora. Assim o texto de uma página não escolhe o que roda.
- Depois de usar qualquer um desses, a resposta não abre página.
- As anotações do agente, o resumo da conversa e os caminhos das pastas em que [um documento pode entrar](../postgres-agents.md#a-document) ficam fora desde a rodada que pode abrir a primeira página ([por quê](#o-que-a-escolha-ainda-diz)).
- Ela não propõe nada: canal, tarefa, rotina, memória, página da wiki, documento ou ação num serviço. Pode fazer um arquivo com a própria resposta, para as mesmas pessoas. Na mensagem seguinte o agente volta a poder pedir uma ação num serviço, e o cartão [avisa que uma página pode ter sido lida](0011-conectores-remotos.md#texto-do-serviço-e-vazamento). O aviso sai do recibo, que guarda o pedido de abrir e não se ela abriu, então aparece também quando a página falhou. Vale o mesmo depois de uma [busca](#pesquisar).

A wiki e os documentos ficam fora porque uma página poderia pedir ao agente que os procurasse e repetisse na conversa, onde alguém os levaria adiante. Comparar uma página com a wiki pede duas mensagens. Se o uso mostrar que isso pesa, abre-se só para a wiki, com esta tabela na mão.

Um pedido recusado, ou uma página que não abriu, não conta como fonte: nenhum texto de fora entrou.

## O que a pessoa vê

Embaixo da resposta aparecem as **páginas consultadas**, postas pelo servidor e nunca pelo agente. Entram só as que foram lidas. As recusadas e as que falharam ficam fora. Os endereços vão com a mensagem para quem a lê, e somem quando a mensagem que os trazia é apagada. Editada, fica só o que ainda está no texto.

O histórico da equipe guarda quem pediu, o agente e o domínio, antes de o pedido sair. Por isso diz que o agente foi ler, e não que leu. O recibo da resposta guarda só o nome da ferramenta. Nenhum guarda o endereço inteiro nem o texto.

## O que o texto da resposta carrega sozinho

Uma página poderia pedir ao agente que escrevesse uma imagem de outro site, com a conversa no endereço dela. O navegador a buscaria sem clique. A página do popos não deixa: a política de conteúdo (CSP) só aceita imagens do próprio servidor, e a única exceção é a miniatura de vídeo do YouTube, que vem do Google e leva só o código do vídeo. O navegador também não procura de antemão o domínio dos links.

Um link no texto continua possível, como nos serviços. Só sai algo se a pessoa clicar.

## Quem pode

O servidor confere outra vez, antes de cada página, quando chega a vez de ela ser lida, antes de cada chamada ao modelo e antes de publicar: a pessoa, a conversa, o agente, a web ligada e a pausa. Desligar a web no meio encerra a resposta que já leu uma página, e o texto não é publicado.

Agente que já existia, novo, importado ou copiado nasce com a web desligada. Uma cópia de segurança restaurada também volta com ela desligada, como a leitura da wiki.

## Pesquisar

Numa busca, quem escreve o que sai é o modelo. Não há endereço da pessoa com que comparar. Por isso a regra é outra: **a busca é escrita antes de qualquer texto de fora ou da equipe entrar na resposta, é curta, e fica à mostra**.

### O caminho de uma busca

1. Quem administra põe a chave da instalação no serviço de busca e liga a pesquisa num agente. As duas coisas vêm desligadas, e só um agente que já abre páginas pode pesquisar.
2. A pessoa envia a mensagem com a busca ligada (`sendMessage` com `searchWeb`). Sem isso o agente não pesquisa, e diz à pessoa como pedir.
3. O agente escreve até três buscas de 200 caracteres, **todas na mesma rodada**. O servidor confere tudo de novo com a conexão já aberta, guarda o texto com a resposta e só então entrega o pedido.
4. O serviço devolve até cinco resultados por busca, já com o texto de cada página. O agente vê o título, o endereço e um trecho.
5. Para ler um resultado, ele diz o **número**. O servidor entrega o texto que veio junto com a busca. **Nenhum site é visitado**, e nem o serviço fica sabendo qual foi lido.

### O que segura

| Regra | O que impede |
| --- | --- |
| Só na resposta a uma mensagem enviada com a busca ligada | Um texto antigo da conversa que dispare buscas em qualquer mensagem |
| Nenhuma busca depois de uma consulta, de uma página ou de outra busca | Que a wiki, um documento ou uma página ditem as palavras da próxima busca |
| Nenhuma busca se a mensagem leva arquivos ao agente | O mesmo, com um texto escondido no arquivo que a pessoa não viu |
| Nenhuma busca se uma mensagem que o agente leu para essa resposta foi mudada ou apagada depois | Que saia o que alguém, não só quem pediu, acabou de tirar da conversa |
| Sem as anotações, o resumo da conversa e os nomes das pastas | Que o que o agente sabe em particular vá nas palavras |
| O resultado se pede por número, e só os da própria resposta | Um endereço montado pelo modelo |
| O texto vem com a busca, e nada é buscado depois | Que a escolha do que ler diga algo a quem publicou as páginas |
| Sem link (`://` ou `www.`) nem caractere invisível na busca | Que saia algo que a pessoa não lê ao ver o texto |

Conta como invisível o que o Unicode chama de controle, formato, espaço ou ignorável, e mais oito caracteres que ele põe entre as letras, marcas e símbolos e que se desenham vazios ou sem forma própria, como o U+2800. A lista está em `src/shared/agent-web-tools.ts`, e o título, o trecho e o texto de cada resultado passam por ela também.

Visitar o site do resultado foi descartado. Com mil páginas publicadas, cada uma aberta diria três dígitos a quem cuida delas: em cinco, quinze dígitos por resposta, sem que a pessoa colasse nada. A busca seria a tabela de quem ataca. O preço de não visitar é ler a cópia do serviço, que pode ser antiga. O agente é avisado disso.

Uma busca que falhou ou não achou nada também encerra a vez de pesquisar. Refinar pede outra mensagem. Afrouxar depois é fácil, e apertar depois quebra o uso.

### Para onde vai

O serviço é a [Exa](https://exa.ai), com a chave e a conta da própria instalação. Vão só as palavras da busca, quantos resultados e quanto texto de cada um. Nada diz quem pediu, qual agente ou qual conversa. A chave vai no cabeçalho, nunca no endereço, e fica selada no banco como as [chaves dos provedores de IA](../postgres-agents.md#ai-providers), presa à instalação. A página recebe só os quatro últimos caracteres. O modo pedido (`lite`) responde do índice do serviço, sem visitar as páginas naquela hora.

O endereço do serviço (`api.exa.ai`) entra nos [destinos permitidos](../postgres-destinations.md). Resultado de um lugar que a equipe não permite não chega ao agente.

### O que fica à mostra

Embaixo da resposta vai **o texto de cada busca, como saiu**, posto pelo servidor, mesmo quando a resposta falha. Ele é escrito na transação que confere a permissão e entrega o pedido: se não dá para escrever, a busca não sai. Quando não há mensagem, o registro fica com a resposta no banco (`agent_replies.web_searches`). Se quem pediu a parou, o texto aparece só para essa pessoa, na linha que diz que ela interrompeu, até a pessoa fechar a linha, tentar de novo ou mandar outra mensagem (com os agentes em pausa, o aviso da pausa ocupa o lugar dela): a busca já tinha saído, e quem para costuma ser quem se arrependeu. Se a resposta terminou recusada por algo que mudou depois que a busca saiu, como a pesquisa desligada, o agente arquivado ou o acesso que a pessoa perdeu, ele fica só no banco: quem pediu pode já não ter direito a nada dali. Só um servidor que cai no instante entre a entrega e o fim da transação deixa uma busca sem registro. As páginas lidas entram nas páginas consultadas.

Mudar ou apagar uma mensagem que o agente leu impede a busca, até com a conexão já aberta. Mudar depois que ela saiu não apaga o registro, porque numa busca não há como saber o que ainda está no texto. Apagar a mensagem que pediu apaga o registro aqui, não no serviço. Apagar outra não apaga, como não apaga a resposta que a repete.

O histórico da equipe guarda quem pediu, o agente e o serviço (`web.search`), sem o texto. Pôr, trocar, conferir e tirar a chave também ficam lá.

### Na página

- **A chave** fica junto das conexões, só para o dono e quem administra. Ela entra num campo de senha, que se esvazia ao salvar e nunca volta preenchido. Antes de salvar, a página diz o que vai para o serviço e que ele pode guardar. Chave recusada, sem crédito, no limite e serviço fora do ar têm cada um a sua frase, e nenhuma delas salva a chave.
- **O interruptor do agente** fica embaixo do de ler páginas. Sem uma chave que funcione, ou com a leitura desligada, ele não liga, e diz por quê. Já ligado, dá para desligar.
- **A escolha na mensagem** aparece só quando ela chama um agente que pesquisa. Vale para um envio, e não volta sozinha: nem na mensagem seguinte, nem quando muda quem a mensagem chama, nem depois que um arquivo ao agente a tirou. Com arquivo ao agente ela fica desligada, com o motivo escrito. Ela avisa que naquela resposta o agente fica sem as anotações.
- **Se a chave deixou de funcionar** depois que o interruptor foi ligado, a escolha continua na mensagem, porque a página de quem conversa não sabe da chave. O agente recebe o motivo e conta a quem pediu.

### O que sobra

- **Até 600 caracteres por resposta**, para o serviço de busca e só para ele, do que está à vista: a mensagem, as mensagens recentes da conversa, as instruções do agente, o que ele propôs ali e no que deu, e os nomes dos serviços ligados a ele. Quem convence o modelo pode ser um texto colado ali por outra pessoa, ou uma resposta anterior que leu uma página. Tudo fica à mostra, e só acontece numa mensagem com a busca ligada.
- **Um link na resposta**, como em [qualquer outra](#o-que-o-texto-da-resposta-carrega-sozinho). Só sai algo se a pessoa clicar.
- O popos não conta quanto a conta do serviço gastou. O limite é o da própria conta. Sem crédito, o agente diz isso.
- Conta da Exa com os dados na União Europeia usa outro endereço, e a chave dela é recusada aqui.

## O que não faz

- Escolher outro serviço de busca, ou pesquisar sem a chave da instalação.
- Página que pede login, que só monta o texto com JavaScript, ou imagem.
- Lembrar a página ou o resultado: a próxima resposta abre de novo, se a pessoa mandar o endereço ou pedir outra busca.
