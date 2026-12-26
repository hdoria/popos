# Fontes e orientações da wiki no PostgreSQL

Na instalação, qualquer pessoa com acesso ativo pode adicionar uma nota, um link público ou um arquivo à [wiki](postgres-wiki.md). Todos os membros podem ler o texto e baixar os originais, inclusive quem só vê alguns canais. Só o dono e os administradores podem remover uma fonte ou mudar as orientações de escrita.

## O que o servidor recebe

| Método | Comportamento |
| --- | --- |
| `wikiAddNote` | Guarda o texto e o título informado. Sem título, usa até 60 caracteres da primeira linha ou o nome padrão de uma nota. |
| `wikiAddFile` | Lê o arquivo uma vez. Guarda o texto extraído e os bytes originais juntos. |
| `wikiAddLink` | Lê uma página pública por HTTP ou HTTPS e guarda o endereço e uma cópia do texto. |
| `wikiKeepMessage` | A pedido da pessoa, salva o texto de uma mensagem de canal aberto como nota da equipe. |
| `docToWiki` | Publica na wiki uma cópia da versão atual de um documento da equipe. |
| `wikiSources` | Lista os metadados das 100 fontes mais recentes, com a quantidade de propostas de cada uma. |
| `wikiSource` | Localiza uma fonte pelo `id` ou pelo destino `file` do link. Inclui o texto com o título em Markdown. Se a fonte foi removida, devolve `null`. |
| `wikiOpenOriginal` | Devolve o nome seguro e o arquivo em base64. Para notas, links e fontes ausentes devolve `null`. |
| `wikiRemoveSource` | Apaga o texto e o arquivo original. As páginas e o histórico continuam disponíveis. |
| `wikiSchema` | Mostra as orientações de escrita da instalação. Até a primeira gravação, usa o texto inicial no idioma do servidor. |
| `wikiSaveSchema` | Substitui as orientações. Uma gravação de texto vazio deixa as orientações em branco. |

A inclusão só termina quando há texto para ler. A fonte fica com `status: 'done'`. Salvar uma fonte dispensa o uso da IA. A wiki só busca uma página externa quando a pessoa pede para importar o link. O dono ou um administrador pode solicitar uma [proposta de mudança](postgres-wiki-changes.md) separadamente. Cada fonte recebe um link `[[fontes/…]]` próprio. Mesmo que alguém apague a fonte e envie outra com o mesmo título no mesmo minuto, a citação antiga continua apontando para a fonte removida.

## Links públicos

A migração `0050_wiki_links.sql` acrescenta o tipo `link` e o campo `url`. Toda a equipe pode ler o endereço e o texto, inclusive quem entrar depois. A wiki guarda os parâmetros da consulta e descarta o fragmento depois de `#`. Use um endereço público, sem códigos de acesso. O site recebe uma requisição do servidor.

O servidor confere se a pessoa ainda participa da equipe antes de iniciar a leitura, antes de abrir a página que veio e outra vez na gravação. Se o banco falhar numa dessas conferências, a pessoa recebe o aviso comum de tentar de novo, e não o de que a página não pôde ser lida. O endereço de até 4.000 caracteres precisa usar HTTP ou HTTPS na porta padrão, sem usuário ou senha. O leitor usa [safeFetch](../src/core/safe-fetch.ts), que confere os endereços de rede a cada redirecionamento e recusa a rede interna. Também confere os [destinos permitidos](postgres-destinations.md) pela equipe, no endereço pedido e em cada redirecionamento: fora da lista, nada é lido e a recusa fica no histórico só com o domínio. A lista que vale é a de quando a página começa a ser baixada, e não a de quando a pessoa pediu. Na gravação, o servidor confere com a lista daquela hora o endereço pedido e todos por onde a página passou. A conexão com o banco fica livre durante a leitura.

Cada pessoa pode adicionar um link por vez. As [páginas que os agentes abrem](adr/0018-paginas-da-web.md) contam à parte. O leitor tem até 20 segundos para baixar a página e até 20 para abrir o que veio, e aceita páginas HTML de até 5 MiB, e textos e PDFs de até 20 MiB. Falhas e páginas sem texto deixam a wiki como estava. A fonte mostra o texto simples, sem carregar as imagens da página. Consultar a cópia dispensa outro acesso ao site. O botão para pedir uma proposta à IA continua exclusivo do dono e de administradores.

## O processo que lê

Cada link ou arquivo é lido por um [processo só dele](../src/server/reader-process.ts), que começa e acaba com a leitura e não herda os segredos do servidor. Uma página ou um PDF pequeno pode ocupar gigabytes depois de aberto. O V8 limita só a parte dele, e quando ela acaba encerra o processo inteiro. Por isso a leitura não roda dentro do servidor:

- O V8 do leitor tem até 192 MiB, e o processo todo, com o que fica fora do V8, até 384 MiB. Passou disso, a leitura acaba ali e a pessoa recebe a mesma mensagem de uma página que não abriu.
- Uma planilha de 50 mil linhas e 8 colunas cabe nisso com folga. O leitor guarda só o que o V8 precisa para o que é novo (`--max-semi-space-size`), e o que escreve datas, valores e porcentagens é feito uma vez, não a cada célula.
- Se o servidor acabar no meio de uma leitura, o leitor acaba junto. Se estiver ocupado, acaba em até 60 segundos.
- No servidor inteiro, um arquivo ou uma página é aberto por vez. Os outros esperam até 20 segundos e depois a pessoa ouve que há leituras em andamento ([servidor](server.md)).
- A página é baixada antes de pedir essa vez, uma por vez. O lugar passa de uma pessoa para outra: quem tem vários links parados entra na fila uma vez só, e o link de outra pessoa espera no máximo um deles. Um site lento não atrasa a abertura do app nem os arquivos. A exceção é o servidor com 64 MB ou mais por enviar: aí só há lugar para um leitor, o arquivo espera a página, e vai primeiro quem achar o lugar livre, sem rodízio entre pessoas ([a regra](server.md)). Enquanto baixa ou espera a vez, o leitor ocupa cerca de 40 MB só dele, e 74 MB com a maior página aceita. Um site pode fazê-lo guardar mais, mandando a página em pedaços de 1 byte. Por isso, até a página ser aberta, o processo todo tem até 160 MiB, contando o que divide com o servidor. Passou disso, a leitura acaba ali, como no limite acima. Pode acontecer também com uma página de mais de 10 MiB que venha em pedaços de 50 bytes ou menos.
- Se a pessoa perder o acesso, ou o endereço pedido sair da lista, enquanto a página baixa, ela não é aberta, nem para um agente nem para a wiki. Se quem sair da lista for um lugar para onde a página foi redirecionada, ou se a mudança vier com ela já aberta, o texto é descartado: não é gravado nem chega ao agente. O link que alguém pôs na wiki para de ser lido assim que essa pessoa perde o acesso, e o lugar passa para o próximo. Fechar a tela não o interrompe: a página é lida e guardada.
- Quando o servidor para, por uma atualização ou um reinício, os links e os arquivos que ainda esperam a vez, baixam ou são abertos param na hora, e quem os adicionou ouve que nada foi salvo. Vale também para os arquivos de Documentos. O que já foi lido termina de ser gravado antes. Assim um site que não responde ou um arquivo que custa a abrir não segura [a parada](server.md).
- Se faltar memória no contêiner antes disso, o Linux encerra o leitor, e não o servidor. Vale no Compose. No Kubernetes o contêiner inteiro costuma ser encerrado junto, então não dê a ele menos de 1 GiB.
- O leitor recebe do servidor só o idioma e os certificados de `NODE_EXTRA_CA_CERTS` e `NODE_USE_SYSTEM_CA`.
- O leitor de links só vai aos endereços que os [conectores](adr/0011-conectores-remotos.md) aceitam. Ficam de fora a rede interna, os metadados das nuvens, as faixas de documentação e os endereços IPv6 que carregam um IPv4 dentro, como os de NAT64.

## Arquivos e limites

- A wiki aceita PDF, DOCX, XLSX, CSV, TXT, MD, MARKDOWN, JSON, LOG, YML e YAML de até 10 MiB por arquivo. Aplica as verificações de nome, base64, tamanho, formato e conteúdo de [Documentos](postgres-documents.md).
- O leitor de PDF, Word e Excel é compartilhado com Documentos e roda fora da transação. Um arquivo é lido por vez no servidor, e o seguinte espera até 20 segundos. O leitor tem até 20 segundos por arquivo e o [limite de memória](#o-processo-que-lê) dos links. Se a leitura falhar ou o texto estiver vazio, nada é gravado.
- A wiki guarda até 400.000 caracteres extraídos por arquivo e preserva todo o original. Cada nota e o texto das orientações podem ter até 1.000.000 de caracteres.
- O conjunto de fontes da instalação pode ter até 10.000 itens e ocupar até 4 GiB, somando os textos, os endereços e os originais. Esse espaço é contabilizado separadamente de Documentos.

Enquanto houver um convite válido de membro ainda sem uso, a publicação de um documento exige que a pasta conceda leitura ou edição a todos. Concessões individuais não incluem quem ainda vai entrar. Um convite de administrador não muda a regra porque administradores já leem as pastas da equipe. A cópia fica na wiki, mesmo se a pasta original perder acesso mais tarde.

## Mensagens de canal

O [servidor](../src/core/postgres/wiki-messages.ts) recebe apenas o identificador da mensagem. A pessoa precisa ter a permissão `post` e todos na instalação precisam conseguir ler a mensagem, inclusive membros desconectados ou com acesso limitado a alguns canais. A conferência inclui convites válidos ainda sem uso, só pelo que foi escolhido para a pessoa: o que ela veria pelas equipes do convite não conta, porque uma equipe pode ser apagada antes da entrada. Uma resposta de agente precisa estar concluída. O servidor verifica a situação da conta, a visibilidade do canal e o limite de histórico na mesma transação. A entrada de um convidado, o fechamento do canal e uma revogação de acesso aguardam a conclusão dessa verificação e da gravação.

Mensagens de canais fechados, conversas entre duas pessoas, DMs e mensagens anteriores ao primeiro convite ficam de fora, inclusive para o dono. Uma mensagem sem texto gera uma recusa. A nota recebe o nome do canal como título. Só o texto da mensagem escolhida entra na nota. Anexos, mensagens vizinhas e detalhes do autor ficam fora da cópia. O retorno é zero porque o método conta propostas de mudança. A nota passa a ser uma fonte da equipe, acessível também a futuros integrantes.

## Publicação de documentos

Para usar `docToWiki`, a pessoa precisa ter permissão de edição na pasta da equipe e informar o identificador e a versão do documento. Todos na instalação precisam conseguir ler a pasta. O servidor confere essas condições a cada tentativa e recusa documentos na lixeira, rascunhos, revisões pendentes e versões desatualizadas.

A primeira publicação copia o original e o texto já extraído e registra `sent-to-wiki` no histórico do documento. Mesmo quando dois editores publicam ao mesmo tempo, a wiki mantém uma única fonte para o par `document_id` e `document_version`. Esses campos ficam restritos ao banco. Se a fonte já existe, a chamada devolve a mesma fonte sem emitir outro evento nem repetir o histórico.

Mover, atualizar ou apagar o documento preserva as cópias publicadas. Publicar uma nova versão cria outra fonte. O dono ou um administrador pode remover a fonte da wiki. Uma publicação posterior daquela versão, se ainda estiver disponível e autorizada, recebe um novo identificador.

## Gravação e acesso

A [migração 0030](../db/migrations/0030_wiki_sources.sql) cria `wiki_sources` e `wiki_instructions`. O campo `file` identifica uma citação e os bytes ficam na própria linha do banco. O [núcleo](../src/core/postgres/wiki-sources.ts) usa as transações de `PostgresWiki` para conferir a pessoa pelo identificador da sessão. A leitura usa uma única visão dos dados. Nas gravações, a trava compartilhada de administração protege a conferência do papel e a trava da wiki serializa mudanças e a verificação de espaço. Ao publicar um documento, a trava da wiki vem antes da de Documentos.

A remoção recusa propostas pendentes ou em conflito ligadas à fonte. O histórico de versões das páginas já alteradas continua disponível. O registro da remoção em `activity` guarda os identificadores da pessoa e da fonte, sem copiar o título nem o texto. Toda essa operação ocorre em uma transação. O [servidor](../src/server/postgres-wiki-sources.ts) avisa as telas por um evento `wiki` depois do commit. Nenhum aviso é emitido em caso de falha, recusa ou gravação sem alteração.

## Verificação

Os testes usam conteúdo fictício. O primeiro comando dispensa banco. O segundo cria instalações descartáveis em Docker e também compara o esquema Drizzle com o catálogo migrado. O `postgres-stop-links` para o servidor montado (`npm run build`).

```sh
NODE_OPTIONS=--no-experimental-sqlite npx vitest run test/postgres-wiki-sources-rules.test.ts test/postgres-wiki-sources-ui.test.tsx test/wiki-extract.test.ts test/safe-fetch.test.ts test/read-document.test.ts test/slow-links.test.ts test/postgres-document-reader.test.ts
POSTGRES_PROOF=1 npx vitest run test/postgres-wiki-sources.test.ts test/postgres-wiki-link-access.test.ts test/postgres-stop-links.test.ts test/postgres-stop-files.test.ts test/postgres-wiki-messages.test.ts test/postgres-documents-wiki.test.ts test/postgres-drizzle-schema.test.ts
```
