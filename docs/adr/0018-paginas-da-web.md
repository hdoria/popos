# Páginas da web numa resposta

**Decisão de 25/12/2026.** Um agente abre a página ou o PDF público cujo endereço a pessoa escreveu na mensagem que o chamou, lê o texto e responde com ele. Vem desligado. Só o dono e os administradores ligam, agente por agente. Pesquisar na web fica para depois.

O código está em `src/core/postgres/web-use.ts`, e a página é lida pelo mesmo leitor dos [links da wiki](../postgres-wiki-sources.md#links-públicos).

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
- Ela não propõe nada: canal, tarefa, rotina, memória, página da wiki, documento ou ação num serviço. Pode fazer um arquivo com a própria resposta, para as mesmas pessoas. Na mensagem seguinte o agente volta a poder pedir uma ação num serviço, e o cartão [avisa que uma página pode ter sido lida](0011-conectores-remotos.md#texto-do-serviço-e-vazamento). O aviso sai do recibo, que guarda o pedido de abrir e não se ela abriu, então aparece também quando a página falhou.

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

## O que não faz

- Pesquisar. Ainda falta decidir para onde vai o texto da busca, e quais resultados podem ser abertos sem que o endereço volte a ser escolha do modelo.
- Página que pede login, que só monta o texto com JavaScript, ou imagem.
- Lembrar a página: a próxima resposta abre de novo, se a pessoa mandar o endereço.
