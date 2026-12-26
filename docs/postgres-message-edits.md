# Editar e apagar mensagens no PostgreSQL

Quem escreveu uma mensagem pode mudar o texto dela ou apagá-la. Ninguém muda a mensagem de outra pessoa nem a de um agente, também não o dono da instalação.

As regras ficam em `src/core/postgres/message-edits.ts`, e `src/server/postgres-message-edits.ts` as liga às páginas. Tudo roda numa transação só, que segura a linha da conversa. Por isso, a mudança espera o envio, o resumo ou a resposta que estiver sendo gravado ali, e eles a enxergam depois do commit.

## Quem pode

| Ação | O que a pessoa precisa ter |
| --- | --- |
| Editar | Ter escrito a mensagem, ainda poder lê-la e poder enviar mensagens. Num canal guardado, ninguém edita |
| Apagar | Ter escrito a mensagem e ainda poder lê-la. Vale também num canal guardado e para quem perdeu a permissão de enviar |

Para quem não lê a mensagem, a recusa é a mesma de uma mensagem que nunca existiu.

## O que muda

| Onde | Edição | Remoção |
| --- | --- | --- |
| Texto | O novo no lugar do antigo, com "(editada)" e o horário. O antigo não fica guardado | Sai do banco. No lugar fica "Mensagem apagada", com a conversa que nasceu dela |
| Fotos e arquivos da mensagem | Ficam | Saem do banco, também para quem tem o endereço deles |
| [Reações](postgres-message-reactions.md) | Ficam | Saem do banco e das páginas abertas. Ninguém reage mais a ela |
| Busca | Acha o texto novo | Não acha mais |
| Não lidas | Não muda | Deixa de contar |
| [Avisos em "Pra você"](postgres-notices.md#quando-a-mensagem-muda) | Ficam, com o trecho do texto novo. Acrescentar ou tirar um `@nome` não cria nem desfaz aviso | Saem do banco e das páginas abertas |
| Páginas abertas de quem lê | Mudam, na ordem em que as coisas aconteceram na conversa | Igual |
| Chamada de agente | Nenhum agente é chamado de novo, nem se o texto novo citar um | A resposta que estava na fila ou em andamento é cancelada |
| Ação já decidida ou vencida | Não muda | A aprovada e feita fica como está, e a que ainda não saiu para o serviço é retirada. O canal, a tarefa, a rotina, a página da wiki e o documento que terminaram [sem ser feitos](#o-que-fica) somem da conversa, e o texto deles sai do banco |
| Ação à espera de aprovação | Continua, mesmo que o texto novo não cite mais o agente | É retirada: some da caixa de entrada e da conversa e não pode mais ser aprovada. O que ela faria sai do banco |
| O que um agente [guardou](postgres-agent-memories.md) a partir dela | Fica como foi aprovado | Sai do banco, também se alguém tiver mudado o texto depois |
| Pergunta aberta do agente | Continua | Fecha, e o texto e as opções saem do cartão no banco |
| Orientação dada numa nova tentativa da resposta | Fica | Sai do banco |
| Motivo que a IA deu ao [escolher quem responde](postgres-agents.md#when-the-ai-chooses) | Fica, como a resposta | Sai do banco e das páginas abertas. A resposta passa a dizer só que foi por escolha automática |
| [Buscas e páginas da web](adr/0018-paginas-da-web.md#o-que-fica-à-mostra) à mostra embaixo da resposta a ela | As buscas ficam. Some a página cujo endereço só estava no texto antigo | Somem do banco e das páginas abertas |

Editar com o mesmo texto não muda nada, e a página não recebe aviso. Apagar de novo também não. Uma mensagem sem texto só pode existir se tiver foto ou arquivo: sem eles, o servidor pede para apagar.

Enquanto um agente ainda vai responder à mensagem, ou está respondendo, o texto novo tem o mesmo limite do envio a um agente (`AGENT_LIMITS.input`), e a recusa é a mesma. Depois disso pode passar dele, mas aí a resposta não pode ser tentada de novo nem continuada.

Quando a mesma pessoa edita em dois aparelhos ao mesmo tempo, fica o último texto que chegou. Uma edição que chega depois da remoção é recusada.

O reenvio de uma mensagem cuja confirmação se perdeu usa o mesmo identificador e não grava nada: a mensagem continua como está agora, editada ou apagada. O recibo do envio guardava um resumo criptográfico (SHA-256) do que foi enviado, e de um texto curto dá para descobrir o original. Por isso, a edição e a remoção o limpam. Daí em diante, o identificador basta para reconhecer o reenvio, sem comparar o conteúdo.

## O que os agentes leem

A partir da resposta seguinte, o agente lê o texto novo de uma mensagem editada, e uma apagada não vai mais no pedido, nem com as fotos e os arquivos.

Uma resposta em andamento segue estas regras:

- **Edição de uma mensagem que ele leu:** o agente termina com o texto que já leu, também se o novo não citar mais ele.
- **Edição enquanto a primeira chamada espera a vez na assinatura:** nada saiu para o serviço de IA ainda. A chamada é montada de novo com o texto novo, e o antigo não sai. Valem as duas regras abaixo, como antes de ele começar.
- **Edição que tira a citação do agente, antes de ele começar:** ele não é mais chamado. Vale também quando outro agente entra no lugar dele, e o que entrou não é chamado.
- **Edição que deixa só os arquivos, antes de ele começar:** ele não é mais chamado, porque arquivo sem texto não chama ninguém.
- **Remoção do pedido:** a resposta é cancelada, e a chamada ao serviço de IA, interrompida.
- **Remoção de outra mensagem que ele leu:** ela fica fora das próximas rodadas da mesma resposta, com o aviso dos arquivos que tinha, e o resumo privado que saiu com ela também. Se a chamada ainda esperava a vez na assinatura, é montada de novo sem ela. O que já saiu para o serviço de IA não volta.
- **Edição ou remoção de uma mensagem que ele leu, antes de uma [busca na web](adr/0018-paginas-da-web.md#pesquisar) sair:** a busca não sai, seja de quem for a mensagem, e o agente é avisado.
- **Edição ou remoção numa conversa lateral que ele pesquisou:** a resposta para sem ser publicada, porque o que ele achou mudou.

## Resumos

Um resumo feito por IA pode repetir o que a mensagem dizia. Por isso:

| Resumo | Edição | Remoção |
| --- | --- | --- |
| Do canal e da conversa lateral, feito por IA a partir da mensagem | Sai, também se alguém tiver acertado o texto depois | Igual |
| Do canal e da conversa lateral, escrito à mão desde o começo | Fica | Fica |
| Da conversa privada, feito por IA a partir da mensagem | Sai, também se a pessoa tiver acertado o texto depois | Igual |
| Da conversa privada, escrito à mão desde o começo | Fica: é um texto da própria pessoa | Sai, se foi escrito depois da mensagem |

Antes de apagar numa conversa privada, a tela avisa quando o resumo vai junto. Um resumo que a IA estava fazendo com o texto antigo não é guardado.

Os resumos de conversa privada anteriores à migração não dizem quem os fez. Todos contam como feitos por IA a partir do que havia na conversa quando foram salvos: saem na edição e na remoção de uma mensagem anterior a eles, mesmo os escritos à mão. Perder um resumo é melhor do que deixar nele, sem ninguém saber, o texto que alguém tirou. Quem esvazia o resumo e escreve de novo passa a ter um escrito à mão.

Quem quiser pede um resumo novo, que já nasce sem o texto antigo.

## O que fica

- O que alguém copiou de propósito: página da wiki, documento, lembrança ou tarefa.
- A resposta de um agente ou de uma pessoa que repete o texto. Cada um apaga só o que escreveu.
- A busca na web que já tinha saído na resposta a outra mensagem, mesmo que repita o texto desta. O que foi ao serviço de busca não volta.
- O motivo que a IA deu ao escolher quem respondia a outra mensagem. Ela lê também as anteriores, e o motivo sai com a pergunta que ele acompanha.
- A mensagem em que o agente perguntou ou propôs algo. Ela pode repetir o texto da pergunta e, na conversa privada, o nome do que foi proposto: o canal, a tarefa, a rotina, a página da wiki ou o documento. Vale também quando o que foi proposto não chegou a ser feito.
- A ação aprovada e feita, com os dados dela, e a pergunta que já tinha sido fechada. São o registro do que foi decidido, e só quem pediu os lê.
- A ação num serviço conectado que já tinha sido decidida ou vencida, seja qual for o fim dela, também a aprovada que a remoção impediu de sair. O que ela tentou no serviço pode precisar ser conferido depois.
- Do que saiu ou foi fechado com a mensagem e das respostas do agente, as linhas sem o texto: quando foram feitas, por qual agente e como terminaram. A busca em conversas laterais depende delas.
- As cópias de segurança. A mensagem volta se uma cópia feita antes da remoção for restaurada.

O canal, a tarefa, a rotina, a página da wiki e o documento que o agente propôs e que não foram feitos não ficam. Fora o nome, que pode estar na mensagem do agente, o texto deles só existia na proposta, e sai com a mensagem, seja qual for o motivo: a pessoa recusou, o prazo passou, alguém perdeu o acesso ou o agente foi arquivado, a criação não deu certo depois do sim, ou a página ou a pasta mudou antes do sim. Quando o agente é [apagado de vez](postgres-agents.md#deleting-an-archived-agent), o texto sai do mesmo jeito. O das mensagens e dos agentes apagados antes de esta regra existir continua no banco.

A lista de citações de uma resposta de agente aponta para a mensagem. Quem abre a citação vê a mensagem como está agora.

## No banco

A migração `0071_message_edits.sql` acrescenta `edited_at` e `deleted_at` a `messages`. Uma mensagem apagada mantém a linha, para a conversa que nasceu dela continuar no lugar, e o banco recusa que ela tenha texto. Duas colunas guardam o que a edição não deixaria mais saber: `sent_with_handles`, em `messages`, diz se a mensagem citava alguém quando foi enviada; `summary_through`, em `conversations`, diz até que mensagem a IA leu para fazer o resumo privado, e a migração a preenche nos resumos que já existiam. A migração também aceita sem texto uma pergunta cancelada (`agent_questions`) e sem o resumo criptográfico um recibo de envio (`message_receipts`).

As páginas usam `editMessage` e `deleteMessage`. A mudança chega como `message_changed`, com a mensagem inteira como está agora, só a quem a lê.

Os testes estão em `test/postgres-message-edits.test.ts` e `test/postgres-message-edits-ui.test.tsx`.
