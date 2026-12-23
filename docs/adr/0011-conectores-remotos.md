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

## Depois de restaurar um backup

Os conectores voltam "Aguardando conferência", e nenhum agente tem acesso até um administrador conferir e dar de novo. O acesso pode ter sido retirado depois da cópia, e o registro de revogações não guarda isso. É a mesma regra da [leitura da wiki e das pastas](0006-leitura-pelos-agentes.md).

## O que foi descartado

- **Processos locais (stdio).** Rodariam código de terceiros dentro do servidor da empresa. Pedem isolamento e uma decisão própria.
- **Liberar rede interna pela tela.** Um administrador da empresa não é o operador do servidor.
- **Reaproveitar o núcleo local.** Ele guarda em SQLite e segura conexões abertas com processos. O servidor usa o mesmo catálogo e as mesmas regras de classificação, com outro cliente.
- **Manter a sessão MCP aberta.** Cada uso abre e fecha a sua. Custa uma ida a mais e não deixa estado que sobreviva a uma perda de acesso.
- **Repetir um pedido sem resposta.** Ele pode ter acontecido.

## Consequências

- Quem tem o dump e o `server.key` lê os tokens. O [backup](../backup.md) já trata os dois como o mesmo segredo.
- Google, Slack e Figma pedem um aplicativo da empresa. Conectar leva alguns minutos e, no Figma, depende de aprovação deles.
- Um Gmail conectado é uma caixa só, para todos os agentes que tiverem acesso. Serve para uma caixa da equipe, não para a de cada pessoa.
- A lista de serviços do catálogo está no código e pede uma versão nova para mudar.
