# Provedores de IA e a guarda das chaves

**Decisão de 22/12/2026.** O dono e os administradores conectam provedores de IA nas configurações. Cada agente usa um deles, com um modelo da lista, ou o padrão da instalação. As [conversas com agentes](../postgres-agents.md) continuam chamando um serviço único, `AgentService`, e cada provedor fica atrás dele.

## Provedores

São oito: OpenAI, Anthropic, Google Gemini, OpenRouter, DeepSeek, Kimi (Moonshot AI), Z.ai e MiniMax. O endereço de cada um está no código, assim como a lista de modelos e o que cada modelo lê. Uma página escolhe da lista e nunca envia um endereço.

Um endereço livre permitiria que um administrador fizesse o servidor acessar a rede interna. Isso pede uma decisão própria e ficou de fora.

A lista de modelos envelhece. Atualizá-la exige uma versão nova. Em troca, o servidor sabe antes de enviar se o modelo lê imagens e PDFs, em que formato e tamanho, e quanto espaço dar a um modelo que pensa antes de responder.

## A chave

A chave fica no banco, cifrada com AES-256-GCM. A chave que cifra é derivada do `server.key` com HKDF-SHA256. O `server.key` já existe em toda instalação, fica no diretório de dados e nunca entra no banco nem no dump. Os dados associados são a versão, o id da instalação, o provedor e o id da linha. Um valor copiado para outra linha, outro provedor ou outra instalação não abre.

O servidor confere a chave com o provedor antes de guardar. A conferência é um pedido que não gera texto. Se o provedor aposentar esse pedido, a mensagem diz isso, e não que a chave foi recusada. Depois disso a chave não volta a nenhuma página: a lista mostra só os quatro últimos caracteres. A auditoria registra quem conectou, conferiu, trocou ou removeu, e qual provedor.

## Quando um provedor não responde

O agente para e a resposta diz por quê. Ele nunca passa sozinho para outro provedor, porque isso mandaria a conversa a uma empresa que ninguém escolheu e cobraria de outra conta.

| Situação | O que acontece |
| --- | --- |
| Provedor removido | A escolha do agente fica guardada. Ele volta a responder quando o provedor for conectado ou quando alguém escolher outro modelo |
| `server.key` trocado por fora | O servidor recusa iniciar, como antes: o banco só aceita a chave com que foi criado |
| Valor que não abre | O provedor aparece como "Precisa de chave nova". O resto do servidor funciona |
| Banco restaurado de um backup | Todo provedor conectado fica em "Aguardando conferência" até um administrador conferir ou trocar a chave |
| Chave trocada durante uma resposta | A chamada em andamento termina com a chave antiga. A próxima usa a nova |
| Modelo trocado durante uma resposta | A resposta é interrompida. As palavras de um modelo não vão para outro |

A conferência depois de restaurar existe porque a chave pode ter sido trocada ou removida depois da cópia. O registro de revogações não guarda isso.

## O que já existia

`TUCANO_OPENAI_API_KEY` e `TUCANO_OPENAI_MODEL` continuam valendo. Sem nada conectado e sem padrão escolhido, o servidor se comporta como antes. Uma chave da OpenAI salva nas configurações tem precedência sobre a do ambiente, com o modelo do ambiente enquanto ninguém escolher um padrão. Enquanto ela espera conferência ou não abre, a do ambiente não entra no lugar. Removê-la devolve a do ambiente.

## O que foi descartado

- **Uma segunda chave mestra no ambiente.** Seria mais um segredo para o operador criar, guardar no backup e perder. O `server.key` já passa por tudo isso.
- **O cofre do Tucano (`src/server/vault.ts`).** Ele cifra um arquivo JSON inteiro. Aqui as chaves precisam da mesma transação da auditoria e das permissões.
- **Chaves só no ambiente.** Trocar uma chave exigiria acesso ao servidor e reinício. O dono da empresa não tem esse acesso.
- **Trocar de provedor quando um falha.** Pelo motivo acima.

## Consequências

- Quem tem o dump do banco não lê as chaves. Quem tem o dump e o `server.key` lê. O [backup](../backup.md) leva os dois em arquivos separados, cifrados para o mesmo destinatário, então quem abre o backup tem as chaves.
- Quem controla o processo do servidor lê as chaves. A cifra não protege contra isso.
- Cada rodada de resposta registra o provedor, o modelo e o uso que o provedor informou. Orçamentos podem somar a partir daí.
- Resumos de canais, wiki e perguntas sobre documentos usam o padrão da instalação. O resumo de uma conversa privada com um agente, ou de um tópico dela, usa o modelo desse agente.
- O limite de uma consulta por rodada continua. Um laço maior de ferramentas entra pelo mesmo `AgentService`, que já devolve as chamadas e a continuação de cada provedor.
