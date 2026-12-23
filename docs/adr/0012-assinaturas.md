# Agentes que respondem por assinatura

**Decisão de 23/12/2026.** O dono e os administradores conectam assinaturas Claude e ChatGPT pela tela, sem terminal e sem chave de API. Pode haver várias, cada uma com um nome. Cada agente escolhe a conta e o modelo, ou usa o padrão da instalação. As [chaves de API](0010-provedores-de-ia-e-chaves.md) continuam como opção.

O funcionamento está em [assinaturas](../postgres-agents.md#subscriptions).

## O programa oficial, no lugar da API

Quem fala com a Anthropic é o Claude Code, e quem fala com a OpenAI é o Codex, os dois como publicados, sem modificação. O servidor os executa como processos filhos, no mesmo contêiner. Ele não chama a API com o token da assinatura.

Os programas não vão na imagem. A licença do Claude Code não dá a outros o direito de redistribuir, e instalá-lo num produto pede os termos comerciais da Anthropic. A do Codex (Apache-2.0) permitiria, mas ele segue o mesmo caminho, que evita 320 MB para quem não o usa. O servidor baixa uma versão fixa no primeiro uso, direto de quem publica, confere tamanho e SHA-256 e guarda no volume de estado. Atualizar a versão é mudar o código. A atualização automática fica desligada.

## A entrada

No Claude, a pessoa abre a página da Anthropic, autoriza e cola na tela o código que a página mostra. O servidor passa o código à entrada do programa que o pediu. Ele não vai para o banco, para o log nem para outra página, vale para aquela tentativa e serve uma vez.

No ChatGPT é o contrário: a tela mostra um código curto, a pessoa o digita na página da OpenAI, e o Codex fica sabendo sozinho. A outra entrada do Codex volta para um endereço da própria máquina, que num servidor não é a da pessoa. A OpenAI recomenda a entrada por código nesses casos e a chama de beta. A pessoa precisa ligá-la nas configurações de segurança do ChatGPT, ou o administrador do workspace.

A tentativa é de quem a começou. Outro administrador não vê a página dela, não a assume nem a cancela.

Cada entrada é feita numa pasta à parte, no mesmo disco e com a mesma permissão. Ela só passa a valer com a gravação no banco: a troca da pasta é o último passo antes de confirmar a transação. Se a pessoa desiste, o prazo vence, o servidor para no meio ou ela deixa de administrar a instalação antes da gravação, o servidor sai da entrada nova, apaga essa pasta e a conta segue como estava. Sem isso, a credencial de quem desistiu, talvez de outra pessoa, ficaria valendo sem registro. Uma chamada em curso termina com a entrada com que começou, e a pasta antiga sai depois dela. Ao subir, o servidor apaga toda pasta que o banco não conhece.

A credencial é escrita e lida só pelo programa, numa pasta da conta com permissão 0700, uma por entrada. O servidor não abre esses arquivos. Ele sabe que a conta está pronta porque pergunta ao programa, e guarda no banco só o nome do plano, nunca o e-mail.

**O e-mail da conta chega ao modelo.** O próprio Claude Code (2.1.356) escreve no pedido de quem é a conta, como se fosse o usuário, e não tem opção para tirar. Também manda à Anthropic, fora do texto, o identificador da conta. O PopOS acrescenta à rodada uma instrução: o e-mail é de quem conectou a assinatura, não de quem pergunta, e não serve de identidade, autoria nem filtro, nem deve ser revelado. A instrução diz também o nome de quem pergunta. Uma instrução reduz o risco e não o elimina: alguém pode convencer o modelo a dizer o e-mail. Uma prova com o programa oficial registra o que ele manda e falha quando isso mudar.

O Codex (0.172.0) não diz ao modelo nada da conta. O identificador dela e a credencial vão à OpenAI fora do texto, como em qualquer pedido da assinatura. A mesma instrução vai nas rodadas dele, e a mesma prova registra o que ele manda.

O e-mail do Claude some com um token feito por `claude setup-token`. Não foi usado porque o PopOS teria de receber e guardar a credencial.

## O que dizem as regras da Anthropic

Lidas em 23/12/2026, em [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance).

| Regra | Aqui |
| --- | --- |
| O programa roda como publicado | A versão é conferida por hash. O comportamento só muda por opções e variáveis do próprio programa |
| Nenhum modo de entrada dele pode ser retirado ou restringido | A tela só oferece a entrada por assinatura, porque uma chave de API vai direto à API, sem o programa. Não respondido se isso conta como restringir |
| A entrada termina no fluxo da própria Anthropic | A página é dela, e quem troca o código pela credencial é o programa. O código passa pela tela do PopOS |
| Ninguém guarda, coleta ou intermedeia a credencial | Fica na pasta da conta, escrita pelo programa |
| Não se pode pagar, revender ou intermediar o uso de outra pessoa | Cada cliente entra com a própria conta. O PopOS não fornece assinatura |
| Os limites dos planos supõem uso comum e individual | Um agente que atende uma equipe fica fora disso |

**O que fica em aberto.** As regras pedem que cada pessoa use a própria conta, e proíbem encaminhar pedidos por um plano em nome de outras pessoas. Um agente que atende a equipe inteira pela assinatura de uma pessoa não é permitido por elas. A Anthropic pode bloquear a conta sem aviso. A tela diz isso antes de cada entrada, também ao entrar de novo, e aponta a chave de API como a escolha segura para uma equipe. Oferecer a função a clientes pede confirmação por escrito da Anthropic. Também fica em aberto se a passagem do código pela tela conta como intermediar a entrada.

## O que dizem as regras da OpenAI

Lidas em 23/12/2026.

| Regra | Aqui |
| --- | --- |
| A pessoa não pode compartilhar a credencial nem pôr a conta à disposição de outras ([termos de uso](https://openai.com/policies/terms-of-use/)). No plano de empresa, uma conta individual não serve a várias pessoas ([contrato de serviços](https://openai.com/policies/services-agreement/)) | Cada cliente entra com a própria conta. Um agente que atende a equipe pela conta de uma pessoa, numa leitura estrita, não é permitido |
| A chave de API é o padrão recomendado para automação ([autenticação](https://developers.openai.com/codex/auth)) | A tela diz isso antes da entrada |
| O Codex não deve ser exposto em ambientes públicos ou não confiáveis (mesma página) | Só quem é da instalação fala com os agentes. O programa não executa nada e fica preso |
| O mesmo arquivo de entrada não serve a trabalhos simultâneos (guia de integração contínua) | Uma conta ChatGPT responde a uma chamada por vez |
| Um aplicativo pago ou hospedado que use o plano pela entrada própria da OpenAI pede um formulário de interesse ([uso do plano em aplicativos](https://developers.openai.com/siwc/token-sharing-open-source)) | O PopOS não usa essa entrada, e sim a do Codex. Não respondido se um PopOS hospedado e vendido cai na mesma exigência |

Como no Claude, oferecer a função a clientes pede confirmação por escrito, aqui da OpenAI.

## O isolamento

Cada programa divide contêiner e usuário com o servidor. Sem proteção, leria o `server.key`, as outras contas e a senha do banco em `/proc`. Por isso o alcance dele é imposto pelo kernel, com Landlock, aplicado pelo `setpriv`:

- Lê o sistema (`/usr`, `/etc`), o próprio programa e nada mais.
- Escreve na pasta da conta e numa pasta vazia, criada para a chamada e apagada depois.
- Não lê `/state`, as outras contas, `/revocations`, `/proc` nem `/tmp`.

O Landlock não cobre a permissão dos arquivos: um programa preso ainda fecharia o `/state` e o `server.key` com `chmod`, e o servidor não subiria de novo. Um filtro seccomp, também aplicado pelo `setpriv`, faz essas chamadas não terem efeito. O programa recebe sucesso, porque também ajusta a permissão dos próprios arquivos. Ao subir, o servidor ainda reabre para si o que encontrar fechado em `/state` e `/revocations`.

O servidor testa isso antes da primeira chamada: um processo preso tem que conseguir ler um arquivo do sistema, ser recusado no `server.key` e não mudar a permissão de um arquivo do servidor. Se não for assim, **a conta não responde**. Nunca roda sem a proteção.

Em volta disso:

- O ambiente é uma lista fixa. Nada do ambiente do servidor passa.
- O programa não descreve ao modelo a máquina em que roda.
- As ferramentas do programa (terminal, arquivos, web, MCP e skills da pessoa) ficam desligadas, assim como os anexos por `@caminho`, que ele leria mesmo sem ferramentas.
- O programa diz com que ferramentas começou. Se a lista não for exatamente a daquela chamada, a resposta é descartada antes de o modelo falar.
- Cada processo tem limite de memória e prazo. Cancelar, remover a conta ou parar o servidor encerra o processo e tudo o que ele abriu, inclusive o que saiu do grupo dele.
- A saída de cada programa é lida até 4 MB, como a resposta de uma API, mais o tamanho do que ele recebeu, porque o Codex repete a mensagem com as imagens. A leitura termina com o programa mesmo que outro processo segure a saída aberta.

A imagem passou para o Debian 13 (trixie), o primeiro cujo `setpriv` tem Landlock.

## As mesmas regras para as ferramentas

O programa faz uma rodada do modelo e para. As ferramentas da rodada são mostradas ao Claude Code por um MCP local que só lista, e ao Codex na abertura da conversa. Quando o modelo pede uma, o servidor encerra o processo e a executa pelo caminho de sempre: autorização, uma fonte por resposta, contexto privado sem `service_read`, limites, aprovação humana e execução única. A rodada seguinte é outro processo, que recebe a conversa e os resultados de novo.

Nada passa de uma conversa a outra: sessão, memória e histórico do programa ficam desligados, e a pasta de trabalho é apagada.

Uma chamada pode esperar a vez, e na primeira vez espera o programa ser baixado. Nesse tempo a pessoa pode perder o acesso ao que ia junto, ou alguém pode apagar ou mudar o texto. Por isso o servidor refaz as conferências logo antes de entregar a conversa ao programa. Se algo mudou, nada sai. Isso vale para as respostas dos agentes, os resumos, as perguntas a documentos, a catalogação e as páginas da wiki.

O custo é um processo por rodada. Manter um processo vivo durante a resposta seria mais rápido, mas ele teria de executar ferramentas através do servidor no meio de uma transação de acesso, e guardaria estado.

## Quando não responde

| Situação | O que acontece |
| --- | --- |
| Limite do plano | O agente diz, com a hora em que renova quando o programa informa. Uma pergunta nova tenta outra vez, porque um limite pode ser de um modelo só |
| Entrada que não vale mais | A conta fica "Precisa entrar de novo" |
| Programa ausente ou host sem Landlock | O agente diz que o servidor não consegue executar o programa |
| Conta removida | A escolha do agente fica, e ele para |

O agente nunca troca de conta sozinho: isso gastaria o plano de outra pessoa. Uma conta reserva, escolhida por quem administra, pode vir depois. As palavras do programa não chegam à tela nem ao log.

## Depois de restaurar um backup

As pastas das contas e o programa ficam fora da cópia. As contas voltam como "Precisa entrar de novo", com os nomes e as escolhas dos agentes.

## Limites aceitos

- O Landlock desta forma cobre o conteúdo e os nomes dos arquivos, não a rede. O programa alcança a rede do contêiner, inclusive o endereço do banco, mas não a senha dele.
- Os processos têm o mesmo usuário. Antes do kernel 6.12 o Landlock não limita sinais, e o `setpriv` 2.41 não oferece esse limite. Um programa comprometido poderia encerrar o servidor, não lê-lo nem impedir que suba de novo.
- O limite de processos é o do contêiner, dividido com o servidor. A memória é conferida a cada segundo, e o programa é o primeiro que o kernel encerra quando falta.
- Quem controla o processo do servidor alcança as credenciais. O isolamento protege o servidor do programa, não o contrário.

## O que foi descartado

- **Um contêiner ou programa separado para cada agente.** Isolaria melhor e daria ao operador outra peça para instalar e manter. Decisão do dono.
- **Chamar a API com o token da assinatura.** As regras proíbem.
- **Entrar com `claude setup-token`.** O PopOS receberia e guardaria a credencial.
- **Levar o programa na imagem.** Pelo motivo acima.
- **Rodar sem proteção quando o host não a tem.** O segredo da instalação inteira ficaria ao alcance de um programa que lê texto de fora.

## Consequências

- O host precisa de Linux com kernel 6.2 ou mais novo e Landlock ligado. Num Mac, sem Docker, as assinaturas não respondem.
- Uma chamada usa cerca de 150 MB nos dois programas. Duas ao mesmo tempo cabem em 1 GB com o servidor. As outras esperam a vez.
- A primeira conexão baixa cerca de 330 MB no Claude e 92 MB no ChatGPT, que ocupam 320 MB depois de abertos.
- Uma versão nova do programa pede uma versão nova do PopOS.
