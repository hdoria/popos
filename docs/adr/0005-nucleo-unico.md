# Um servidor para o navegador e o desktop

**Decisão de 20/12/2026.** O navegador e o [desktop](../desktop-client.md) usam o mesmo [servidor](../server.md). Cada instalação continua com seu PostgreSQL, conforme a [decisão de isolamento](0001-postgresql-por-instalacao.md). Se o banco ficar indisponível, o servidor recusa a operação. O desktop depende da conexão e preserva o arquivo local antigo.

O envio de uma mensagem exige conferir quem pode escrever e quem vai recebê-la. Manter essa regra em dois núcleos já produziu diferenças visíveis. O cliente local aceitava anexos e o servidor PostgreSQL recebia só texto. Vamos manter uma implementação por operação e o [contrato do chat](0002-preservar-contrato-do-chat.md) entre clientes e servidor.

## Como mudar uma operação

1. Registre em teste os casos existentes, inclusive recusa de acesso e falha durante a gravação. O código antigo ainda ajuda a conferir esses casos. O build recusa o núcleo local e o SQLite nos arquivos de execução.
2. Separe a regra que decide o resultado das consultas que leem ou gravam dados. O servidor identifica a pessoa pela sessão e confere o acesso na transação.
3. Use o [esquema Drizzle](../../src/core/postgres/schema.ts) na conexão da transação. As [migrações SQL](../../db/migrations) definem as mudanças do banco. O teste compara o esquema com o catálogo de um banco recém-migrado. Travas e consultas específicas do PostgreSQL podem usar SQL na mesma conexão.
4. Grave a mensagem e seus efeitos persistentes juntos. Publique os eventos de sucesso após o commit. Confira o resultado nas duas interfaces e depois de reiniciar o servidor.

## Consequências

O corte preserva o histórico anterior no disco. A instalação começa vazia. Não há importação automática nem uso offline. O servidor aceita anexos no chat e uma primeira ferramenta com aprovação para criar canal fechado. As demais ferramentas do núcleo antigo continuam fora do piloto. O piloto continua restrito a dados fictícios.

Use um processo do servidor por instalação. As páginas abertas e a ordem dos eventos dependem da memória desse processo. Antes de aceitar vários processos na mesma instalação, teste reenvio após perda da resposta, ordem, retomada dos eventos e revogação durante uma entrega. Uma mensagem reenviada precisa gerar só uma gravação e uma execução por agente solicitado.

O [inventário de funções do Tucano](../plans/tucano-parity.md) relaciona os métodos do servidor às áreas do aplicativo e registra como verificar cada entrega.
