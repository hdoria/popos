# Agentes que respondem por assinatura

**Decisão de 23/12/2026.** O dono e os administradores conectam assinaturas Claude, ChatGPT e Grok pela tela, sem terminal e sem chave de API. Pode haver várias, cada uma com um nome. Cada agente escolhe a conta e o modelo, ou usa o padrão da instalação. As [chaves de API](0010-provedores-de-ia-e-chaves.md) continuam como opção.

O funcionamento está em [assinaturas](../postgres-agents.md#subscriptions).

## O programa oficial, no lugar da API

Quem fala com a Anthropic é o Claude Code, com a OpenAI é o Codex e com a xAI é o Grok Build, os três como publicados, sem modificação. O servidor os executa como processos filhos, no mesmo contêiner. Ele não chama a API com o token da assinatura.

Os programas não vão na imagem. A licença do Claude Code não dá a outros o direito de redistribuir, e instalá-lo num produto pede os termos comerciais da Anthropic. As do Codex e do Grok (Apache-2.0) permitiriam, mas eles seguem o mesmo caminho, que evita 320 MB e 186 a 218 MB para quem não os usa. O servidor baixa uma versão fixa no primeiro uso, direto de quem publica, confere tamanho e SHA-256 e guarda no volume de estado. Atualizar a versão é mudar o código. A atualização automática fica desligada.

## A entrada

No Claude, a pessoa abre a página da Anthropic, autoriza e cola na tela o código que a página mostra. O servidor passa o código à entrada do programa que o pediu. Ele não vai para o banco, para o log nem para outra página, vale para aquela tentativa e serve uma vez.

No ChatGPT é o contrário: a tela mostra um código curto, a pessoa o digita na página da OpenAI, e o Codex fica sabendo sozinho. A outra entrada do Codex volta para um endereço da própria máquina, que num servidor não é a da pessoa. A OpenAI recomenda a entrada por código nesses casos e a chama de beta. A pessoa precisa ligá-la nas configurações de segurança do ChatGPT, ou o administrador do workspace.

No Grok também: a página é a da xAI, e a tela mostra o código que ela deve pedir. Se a xAI não der um código, o Grok espera por um navegador na própria máquina, onde não há ninguém: a tela diz que a xAI não deu o código. Sair da conta apaga a credencial daqui, mas o programa não avisa a xAI. Para encerrar o acesso lá, a pessoa usa o site dela.

A tentativa é da dona da conta, e só ela entra de novo. Outro administrador não vê a página, não a assume nem a cancela. Ele pode remover a conta.

Cada entrada é feita numa pasta à parte, no mesmo disco e com a mesma permissão. Ela só passa a valer com a gravação no banco: a troca da pasta é o último passo antes de confirmar a transação. Se a pessoa desiste, o prazo vence, o servidor para no meio ou ela deixa de administrar a instalação antes da gravação, o servidor sai da entrada nova, apaga essa pasta e a conta segue como estava. Sem isso, a credencial de quem desistiu, talvez de outra pessoa, ficaria valendo sem registro. Uma chamada em curso termina com a entrada com que começou, e a pasta antiga sai depois dela. Ao subir, o servidor apaga toda pasta que o banco não conhece.

O modo como o programa sai não prova que nada foi gravado. Encerrado por um sinal, o Claude Code sai com 143, e o Codex com 0 ou pelo próprio sinal, os dois às vezes com a credencial já escrita. No Claude, só a saída 1 é a recusa do código. No Grok, a entrada vale se ele sai com 0 e a credencial está na pasta à parte; só um dos dois não confirma nada. Em qualquer outro caso sem confirmação, a tela diz que não deu para confirmar, e a pasta à parte é desfeita do mesmo jeito.

A credencial é escrita e lida só pelo programa, numa pasta da conta com permissão 0700, uma por entrada. O servidor não abre esses arquivos. Ele sabe que a conta está pronta porque pergunta ao programa, e guarda no banco só o nome do plano, nunca o e-mail.

**O e-mail da conta chega ao modelo.** O próprio Claude Code (2.1.356) escreve no pedido de quem é a conta, como se fosse o usuário, e não tem opção para tirar. Também manda à Anthropic, fora do texto, o identificador da conta. O PopOS acrescenta à rodada uma instrução: o e-mail é de quem conectou a assinatura, não de quem pergunta, e não serve de identidade, autoria nem filtro, nem deve ser revelado. A instrução diz também o nome de quem pergunta. Uma instrução reduz o risco e não o elimina: alguém pode convencer o modelo a dizer o e-mail. Uma prova com o programa oficial registra o que ele manda e falha quando isso mudar.

O Codex (0.172.0) não diz ao modelo nada da conta. O identificador dela e a credencial vão à OpenAI fora do texto, como em qualquer pedido da assinatura. A mesma instrução vai nas rodadas dele, e a mesma prova registra o que ele manda.

O Grok (1.0.116) também não diz ao modelo nada da conta. O e-mail e o identificador dela vão à própria xAI, em cabeçalhos dos pedidos de configuração, fora do texto. A mesma instrução vai nas rodadas dele, e a mesma prova confere que nenhum dos dois está no pedido ao modelo.

O e-mail do Claude some com um token feito por `claude setup-token`. Não foi usado porque o PopOS teria de receber e guardar a credencial.

## O que dizem as regras da Anthropic

Lidas em 23/12/2026, em [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance).

| Regra | Aqui |
| --- | --- |
| O programa roda como publicado | A versão é conferida por hash. O PopOS só muda o comportamento por opções e variáveis do próprio programa. O workspace da conta também pode mudá-lo ([abaixo](#o-que-o-workspace-da-conta-manda)) |
| Nenhum modo de entrada dele pode ser retirado ou restringido | A tela só oferece a entrada por assinatura, porque uma chave de API vai direto à API, sem o programa. Não respondido se isso conta como restringir |
| A entrada termina no fluxo da própria Anthropic | A página é dela, e quem troca o código pela credencial é o programa. O código passa pela tela do PopOS |
| Ninguém guarda, coleta ou intermedeia a credencial | Fica na pasta da conta, escrita pelo programa |
| Não se pode pagar, revender ou intermediar o uso de outra pessoa | Cada cliente entra com a própria conta. O PopOS não fornece assinatura |
| Os limites dos planos supõem uso comum e individual | Um agente que atende uma equipe fica fora disso |

**O que fica em aberto.** As regras pedem que cada pessoa use a própria conta, e proíbem encaminhar pedidos por um plano em nome de outras pessoas. Um agente que atende a equipe inteira pela assinatura de uma pessoa não é permitido por elas. A Anthropic pode bloquear a conta sem aviso. Por isso a conta [responde só à dona](#para-quem-cada-assinatura-responde) até ela decidir o contrário. A tela diz isso antes de cada entrada, também ao entrar de novo, e aponta a chave de API como a escolha segura para uma equipe. Oferecer a função a clientes pede confirmação por escrito da Anthropic. Também fica em aberto se a passagem do código pela tela conta como intermediar a entrada.

## O que dizem as regras da OpenAI

Lidas em 23/12/2026.

| Regra | Aqui |
| --- | --- |
| A pessoa não pode compartilhar a credencial nem pôr a conta à disposição de outras ([termos de uso](https://openai.com/policies/terms-of-use/)). No plano de empresa, uma conta individual não serve a várias pessoas ([contrato de serviços](https://openai.com/policies/services-agreement/)) | Cada cliente entra com a própria conta. Um agente que atende a equipe pela conta de uma pessoa, numa leitura estrita, não é permitido, e só acontece se a dona escolher. A OpenAI pode suspender ou encerrar a conta de quem viola os termos (mesma página), e a tela diz isso antes de cada entrada |
| A chave de API é o padrão recomendado para automação ([autenticação](https://developers.openai.com/codex/auth)) | A tela diz isso antes da entrada |
| O Codex não deve ser exposto em ambientes públicos ou não confiáveis (mesma página) | Só quem é da instalação fala com os agentes. O programa fica preso às próprias pastas. As ferramentas dele ficam desligadas, e uma conta cujo workspace manda configuração, que poderia ligá-las, não é usada |
| O mesmo arquivo de entrada não serve a trabalhos simultâneos (guia de integração contínua) | Uma conta ChatGPT responde a uma chamada por vez |
| Um aplicativo pago ou hospedado que use o plano pela entrada própria da OpenAI pede um formulário de interesse ([uso do plano em aplicativos](https://developers.openai.com/siwc/token-sharing-open-source)) | O PopOS não usa essa entrada, e sim a do Codex. Não respondido se um PopOS hospedado e vendido cai na mesma exigência |

Como no Claude, oferecer a função a clientes pede confirmação por escrito, aqui da OpenAI.

## O que dizem as regras da xAI

**Os termos de uso da xAI não foram lidos.** Em 23/12/2026 as páginas em `x.ai/legal` recusaram a leitura automática (erro 403), e a recusa não foi contornada. Alguém precisa lê-las antes de oferecer o Grok a clientes ou deixar uma conta responder a todos. A tela pede essa leitura à pessoa antes da entrada.

O que a documentação do próprio programa diz, lida no mesmo dia:

| Texto oficial | Aqui |
| --- | --- |
| O Grok Build pode ser usado sem tela, em scripts e robôs, ou dentro de outros aplicativos ([visão geral](https://docs.grok.com/build/overview), [uso sem tela](https://docs.grok.com/build/cli/headless-scripting)) | O servidor o executa assim, como publicado |
| Não copiar o `auth.json` para pastas compartilhadas, chamados ou conversas (guia de autenticação do programa) | Fica na pasta da conta, escrito e lido só pelo programa |
| A licença do programa é Apache-2.0 | Baixado de `x.ai`, sem modificação |

Nenhum desses textos diz se a assinatura de uma pessoa pode responder a outras. Aplica-se a mesma cautela das outras duas: a conta começa só para a dona, e o aviso ao ampliar diz que os termos podem não permitir.

## Para quem cada assinatura responde

As regras da Anthropic e da OpenAI pedem que cada pessoa use a própria conta. Há também um motivo prático: com entrada por assinatura, o Claude Code põe o e-mail da conta no pedido ao modelo, em toda rodada, e nenhuma opção desliga isso. O Codex e o Grok não fazem isso: o teste com os programas publicados confere o que vai no pedido.

Por isso a conta é de quem entrou nela e, de início, **responde só a essa pessoa**. Responder a todos é escolha dela, depois de um aviso. Administradores podem voltar para "Só para mim" ou remover, nunca ampliar a conta de outra pessoa nem entrar nela de novo. A dona vê, restringe e remove a própria conta com qualquer papel. Conectar, entrar de novo e ampliar são só de quem administra a instalação.

- **Decide quem pediu a resposta**, não quem escreveu o que está no contexto. A verificação fica no único lugar por onde o servidor escolhe quem responde, e quem chama tem de dizer por quem pede. Ela é refeita quando a chamada sai da fila, logo antes do envio. O Grok lê a pergunta de um arquivo e a envia assim que abre, então nele a última verificação é logo antes de abrir o programa. Uma mudança depois disso encerra o processo.
- **Rotina** tem duas pessoas: quem escreveu o pedido e por quem ela roda. Uma conta "Só para mim" exige que as duas sejam a dona dela. Senão, um administrador usaria a conta de outro escrevendo uma rotina, ou rodando a dele.
- **A recusa** não diz de quem é a conta, o nome, o plano nem se ela está funcionando.
- **Suspender** a dona para a conta para todos, também no meio de uma resposta. **Remover** a pessoa apaga a conta: ninguém mais poderia entrar nela nem responder por ela. Quem deixa de ser administrador fica com a conta só para si.
- **Voltar não reabre a conta para todos.** Suspender a dona, ou tirar dela a administração, grava "Só para mim" nas contas dela, na mesma transação e com uma linha no histórico. Reativada ou promovida de novo, ela escolhe outra vez, depois do aviso.
- **Banco fora do ar** no meio de uma chamada também a para, porque ninguém sabe dizer quem ainda pode. O agente diz que o serviço está fora do ar, não que a conta é de outra pessoa.
- **Contas que já existiam** ficam com quem entrou nelas por último, segundo o histórico, e passam a responder só a essa pessoa. A que não tem dona é apagada.

Quem conecta a primeira conta a deixa como padrão da instalação. As outras pessoas recebem a recusa até a dona ampliar ou alguém escolher outro padrão. A tela avisa disso.

**Risco aceito: quem reativa alguém pode entrar como essa pessoa.** [Reativar](../postgres-suspension.md) entrega a quem reativa um link que entra como a pessoa, e o `server.js pair` faz o mesmo para quem cuida do servidor. Com o link, daria para usar a assinatura dela, e ampliá-la se ela administrar a instalação. Só o dono e os administradores reativam, só o dono reativa um administrador, e o histórico guarda quem reativou e toda mudança de para quem a conta responde. Quem não quer correr esse risco remove a conta antes de suspender alguém, ou pede que a pessoa remova. Fechá-lo pediria que a conta exigisse nova entrada depois de cada reativação.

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
- As ferramentas do programa (terminal, arquivos, web, MCP e skills da pessoa) ficam desligadas por opções do PopOS, assim como os anexos por `@caminho`, que ele leria mesmo sem ferramentas. Essas opções não são a última palavra: o workspace da conta pode vencê-las.
- O Codex sai se não conhecer uma das opções que recebe (`--strict-config`). Sem isso, uma chave que mudasse de nome numa versão nova seria ignorada em silêncio.
- Antes de cada execução, a pasta da conta ChatGPT fica só com a credencial (`auth.json`) e o número que o Codex dá a si mesmo (`installation_id`). Um `config.toml`, `AGENTS.md` ou `.env` deixado ali valeria na chamada seguinte.
- O programa diz com que ferramentas começou. Se a lista não for exatamente a daquela chamada, a resposta é descartada antes de o modelo falar.
- O serviço da xAI pode mandar ao Grok configurações, skills e agentes próprios. Tudo isso é desligado nas opções da chamada, e a abertura do programa é conferida: só `search_tool` e `use_tool`, só o servidor de ferramentas do PopOS, nenhuma skill.
- O administrador de um time da xAI pode ter configurações para todo Grok dele (servidores MCP, exigências, hooks), que venceriam as nossas. O programa não as busca, por uma opção no arquivo de configuração de cada chamada (`features.managed_config`): a mesma prova entra como membro de um time e falha se elas forem pedidas, o que acontece sem a opção. As da máquina, em `/etc/grok`, o programa lê sempre. A imagem não as tem, e onde elas existem o servidor não executa o Grok.
- O Grok não tem uma opção que recuse uma configuração desconhecida. A prova pergunta ao programa publicado se ele conhece todas as que recebe, e a versão só muda com o código.
- Do que estiver na pasta da conta, o Grok lê só a credencial. A prova planta ali instruções, skill, hook, MCP e `.env`, e nada disso vale.
- Cada processo tem limite de memória e prazo. Cancelar, remover a conta ou parar o servidor encerra o processo e tudo o que ele abriu, inclusive o que saiu do grupo dele.
- A saída de cada programa é lida até 4 MB, como a resposta de uma API, mais o tamanho do que ele recebeu, porque o Codex repete a mensagem com as imagens. A leitura termina com o programa mesmo que outro processo segure a saída aberta.

A imagem passou para o Debian 13 (trixie), o primeiro cujo `setpriv` tem Landlock.

## O que o workspace da conta manda

Em contas ChatGPT Business, Enterprise e Edu, o Codex baixa da OpenAI a configuração que o workspace impõe, e ela vence as opções do servidor. Numa prova com o programa oficial, um hook e um destino de telemetria enviados assim passaram a valer. O hook é um comando que roda com o alcance do Codex, então leria a credencial, e a telemetria levaria a conversa a outro endereço.

Por isso o servidor pergunta ao Codex o que está valendo (`config/read` com as camadas, e `configRequirements/read`) antes de entregar cada conversa:

- Se algo além das opções do servidor tem conteúdo, ou se o workspace impõe requisitos, nada é enviado. A pessoa lê que o workspace dessa conta define como o Codex roda e que ela não pode ser usada aqui.
- Se o Codex não responde, nada é enviado e a conta continua como estava. O mesmo vale quando a própria configuração não pôde ser baixada.
- A mesma pergunta é feita no fim da entrada. Uma conta dessas é recusada ali, e o servidor sai dela.

Um workspace que não manda nada funciona como uma conta pessoal. Se passar a mandar, a conta para na conversa seguinte.

**Em aberto no Claude.** A Anthropic documenta o equivalente para Team e Enterprise ([server-managed settings](https://code.claude.com/docs/en/server-managed-settings)), que inclui hooks. O PopOS ainda não confere isso, e não foi provado como o Claude Code se comporta aqui com uma conta dessas. O Landlock continua valendo para o que um hook rodasse, mas a pasta da conta está dentro do alcance.

## As mesmas regras para as ferramentas

O programa faz uma rodada do modelo e para. As ferramentas da rodada são mostradas ao Claude Code e ao Grok por um MCP local que só lista, e ao Codex na abertura da conversa. O Grok só alcança ferramentas de fora por duas dele, `search_tool`, que lê como uma funciona, e `use_tool`, que pede uma. A lista vai na instrução, e nenhuma das duas executa nada: não há quem aprove. Quando o modelo pede uma, o servidor encerra o processo e a executa pelo caminho de sempre: autorização, uma fonte por resposta, contexto privado sem `service_read`, limites, aprovação humana e execução única. A rodada seguinte é outro processo, que recebe a conversa e os resultados de novo.

Nada passa de uma conversa a outra: sessão, memória e histórico do programa ficam desligados, e a pasta de trabalho é apagada. No Grok, a pasta inteira do programa é a da chamada, e só a credencial fica na da conta, com os arquivos de trava que ele cria ao lado dela.

O Grok trata o texto que recebe como modelo de documento: `@caminho` anexa o arquivo, e `${` abre uma expressão. Os dois são escritos de outra forma antes de ir. No lugar de cada `@` vai uma marca que não está em nada do que a rodada leva, e a instrução diz o que ela é. Se o modelo a repetir na resposta ou no que pede a uma ferramenta, o servidor devolve o `@`. O que a pessoa escreveu fica como ela escreveu. Sem isso, uma mensagem com `@` traria um arquivo, e uma instrução com `${{` chegaria vazia. As imagens vão depois do texto, e ele as reduz quando são grandes.

Uma chamada pode esperar a vez, e na primeira vez espera o programa ser baixado. Nesse tempo a pessoa pode perder o acesso ao que ia junto, ou alguém pode apagar ou mudar o texto. Por isso o servidor refaz as conferências logo antes de entregar a conversa ao programa. Se algo mudou, nada sai. Isso vale para as respostas dos agentes, os resumos, as perguntas a documentos, a catalogação e as páginas da wiki.

O custo é um processo por rodada. Manter um processo vivo durante a resposta seria mais rápido, mas ele teria de executar ferramentas através do servidor no meio de uma transação de acesso, e guardaria estado.

## Quando não responde

| Situação | O que acontece |
| --- | --- |
| Limite do plano | O agente diz, com a hora em que renova quando o programa informa. Uma pergunta nova tenta outra vez, porque um limite pode ser de um modelo só. O Grok não informa a hora, nem o nome do plano ou o quanto dele foi usado. Ele diz o limite só em palavras, sem código: valem as que o programa publicado conhece, e um erro com outras é falha passageira, não limite |
| Entrada que não vale mais, dita pelo programa | A conta fica "Precisa entrar de novo" |
| O workspace da conta ChatGPT define como o Codex roda | O agente diz que a conta não pode ser usada aqui. Quem administra escolhe outra |
| O programa foi encerrado antes de dizer se a conta está conectada | O agente diz que não houve resposta. A conta não muda |
| Programa ausente ou host sem Landlock | O agente diz que o servidor não consegue executar o programa |
| Conta removida | A escolha do agente fica, e ele para |
| Conta que não atende quem pediu | O agente recusa, sem dizer de quem ela é |

O agente nunca troca de conta sozinho: isso gastaria o plano de outra pessoa. Uma conta reserva, escolhida por quem administra, pode vir depois. As palavras do programa não chegam à tela nem ao log.

## Depois de restaurar um backup

As pastas das contas e o programa ficam fora da cópia. As contas voltam como "Precisa entrar de novo", com os nomes e as escolhas dos agentes, e respondendo só à dona: ela pode ter restringido a conta depois da cópia.

## Limites aceitos

- O Landlock desta forma cobre o conteúdo e os nomes dos arquivos, não a rede. O programa alcança a rede do contêiner, inclusive o endereço do banco, mas não a senha dele.
- Os processos têm o mesmo usuário. Antes do kernel 6.12 o Landlock não limita sinais, e o `setpriv` 2.41 não oferece esse limite. Um programa comprometido poderia encerrar o servidor, não lê-lo nem impedir que suba de novo.
- O limite de processos é o do contêiner, dividido com o servidor. A memória é conferida a cada segundo, e o programa é o primeiro que o kernel encerra quando falta.
- O Codex 0.172.0 não tem opção, no pedido nem na configuração, para o tamanho máximo da resposta. O limite que o servidor pede aos outros provedores não chega a ele. Ficam o prazo, os 4 MB de saída e os limites do plano.
- O Codex pode renovar a entrada antes de responder qualquer coisa. Encerrado no meio, perderia a nova depois de a OpenAI já ter invalidado a antiga. Por isso, ao cancelar, o servidor espera até 5 segundos para encerrá-lo nesse momento. Quem cancelou não espera. Se a renovação levar mais que isso, a conta pode pedir nova entrada.
- O Grok renova a entrada ao abrir, quando faltam cinco minutos ou menos para ela vencer, e logo depois já pergunta ao modelo. Encerrado ali, também perderia a nova: a prova com o programa publicado mostrou a conta pedindo nova entrada. Por isso cada chamada começa por `grok models`, que renova e não pergunta nada ao modelo, com a mesma espera de até 5 segundos. A conversa só vai para o programa depois disso, com as conferências refeitas. Uma chamada que chegue aos cinco minutos finais no meio ainda pode renovar fora dessa espera. Duas chamadas ao mesmo tempo renovam uma vez só, pela trava do próprio Grok, então uma conta dele não precisa responder a uma por vez.
- Uma conta de workspace cuja entrada não vale mais pode aparecer como falha sem resposta, e não como "Precisa entrar de novo", porque o Codex falha antes ao baixar a configuração.
- Quem controla o processo do servidor alcança as credenciais. O isolamento protege o servidor do programa, não o contrário.

## O que foi descartado

- **Um contêiner ou programa separado para cada agente.** Isolaria melhor e daria ao operador outra peça para instalar e manter. Decisão do dono.
- **Chamar a API com o token da assinatura.** As regras proíbem.
- **Entrar com `claude setup-token`.** O PopOS receberia e guardaria a credencial.
- **Levar o programa na imagem.** Pelo motivo acima.
- **Rodar sem proteção quando o host não a tem.** O segredo da instalação inteira ficaria ao alcance de um programa que lê texto de fora.

## Consequências

- O host precisa de Linux com kernel 6.2 ou mais novo e Landlock ligado. Num Mac, sem Docker, as assinaturas não respondem.
- Uma chamada usa cerca de 150 MB no Claude Code e no Codex, e 105 MB no Grok. Duas ao mesmo tempo cabem em 1 GB com o servidor. As outras esperam a vez.
- A primeira conexão baixa cerca de 330 MB no Claude, 92 MB no ChatGPT, que ocupam 320 MB depois de abertos, e 186 MB (ARM) ou 218 MB (x64) no Grok.
- O Grok só entra por assinatura. Uma chave da xAI continua possível pelo OpenRouter.
- Uma versão nova do programa pede uma versão nova do PopOS.
