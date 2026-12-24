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

O servidor faz uma entrada por vez. Cada uma é um processo a mais, com o limite de memória de uma chamada, que dura enquanto a pessoa estiver na página do provedor. Contar a entrada nas vagas das chamadas deixaria os agentes com metade delas, ou sem nenhuma, enquanto a pessoa não terminasse. Quem começa outra entrada desiste da própria, cuja página pode ter sido fechada há tempo. A de outra pessoa não se interrompe: o pedido é recusado, e a tela diz para tentar depois. As saídas de conta também são uma por vez, e esperam na fila. Se o servidor para com saídas na fila, elas não são feitas no provedor.

Cada entrada é feita numa pasta à parte, no mesmo disco e com a mesma permissão. Ela só passa a valer com a gravação no banco: a troca da pasta é o último passo antes de confirmar a transação. Se a pessoa desiste, o prazo vence ou ela deixa de administrar a instalação antes da gravação, o servidor sai da entrada nova no provedor, apaga essa pasta e a conta segue como estava. Sem isso, a credencial de quem desistiu, talvez de outra pessoa, ficaria valendo sem registro. Se o servidor para no meio, a conta também segue como estava, mas ninguém sai da entrada nova no provedor: a pasta é só apagada, o mais tardar no próximo início, quando sai toda pasta que o banco não conhece. Uma que não dá para apagar não impede o servidor de subir: fica para um início seguinte, sem nunca valer, e o log diz só o código do erro.

Se a gravação falha, o servidor relê o banco antes de desfazer, porque ele pode ter gravado e só a resposta ter se perdido. Gravada, a entrada nova vale. Se nem reler dá, as duas pastas ficam, a tela diz que falhou, e o próximo início fica com a que o banco conhece.

Uma chamada em curso termina com a entrada com que começou, e a pasta antiga sai depois dela. Se essa entrada já não é a que vale, por ter sido trocada ou desfeita, o que a chamada diz dela, que acabou ou chegou ao limite, não conta para a conta.

A primeira versão com assinaturas guardava a única entrada na própria pasta da conta. Ao subir, o servidor move essa pasta inteira para o lugar da entrada em vigor, sem abrir nada, e a conta continua valendo. São duas trocas de nome, e um servidor que para entre elas termina no próximo início. Se sobra algo daquela versão ao lado de uma entrada já registrada, uma marca ao lado da pasta da conta (`.past`) impede que um início seguinte tome a sobra por uma troca a terminar. A marca sai quando não há mais sobra. Uma conta registrada cuja credencial não está na pasta, ficou vazia nela ou não pode ser lida passa a pedir nova entrada antes de alguém perguntar algo. Voltar àquela versão depois disso pede uma entrada nova em cada conta.

O modo como o programa sai não prova que nada foi gravado. Encerrado por um sinal, o Claude Code sai com 143, e o Codex com 0 ou pelo próprio sinal, os dois às vezes com a credencial já escrita. No Claude, só a saída 1 é a recusa do código. No Grok, a entrada vale se ele sai com 0 e a credencial está na pasta à parte; só um dos dois não confirma nada. Em qualquer outro caso sem confirmação, a tela diz que não deu para confirmar, e a pasta à parte é desfeita do mesmo jeito.

A credencial é escrita e lida só pelo programa, numa pasta da conta com permissão 0700, uma por entrada. O servidor não abre esses arquivos, com uma exceção: quando o Grok diz que não há ninguém conectado, ele lê a do Grok para saber se ela ainda pode ser renovada ([abaixo](#limites-aceitos)), e não guarda nem mostra o que leu. Ele sabe que a conta está pronta porque pergunta ao programa, e guarda no banco só o nome do plano, nunca o e-mail.

**O e-mail da conta chega ao modelo.** O próprio Claude Code (2.1.356) escreve no pedido de quem é a conta, como se fosse o usuário, e não tem opção para tirar. Também manda à Anthropic, fora do texto, o identificador da conta. O PopOS acrescenta à rodada uma instrução: o e-mail é de quem conectou a assinatura, não de quem pergunta, e não serve de identidade, autoria nem filtro, nem deve ser revelado. A instrução diz também o nome de quem pergunta. Uma instrução reduz o risco e não o elimina: alguém pode convencer o modelo a dizer o e-mail. Uma prova com o programa oficial registra o que ele manda e falha quando isso mudar.

O Codex (0.172.0) não diz ao modelo nada da conta. O identificador dela e a credencial vão à OpenAI fora do texto, como em qualquer pedido da assinatura. A mesma instrução vai nas rodadas dele, e a mesma prova registra o que ele manda.

O Grok (1.0.116) também não diz ao modelo nada da conta. O e-mail e o identificador dela vão à própria xAI, em cabeçalhos dos pedidos de configuração, fora do texto. A mesma instrução vai nas rodadas dele, e a mesma prova confere que nenhum dos dois está no pedido ao modelo.

O e-mail do Claude some com um token feito por `claude setup-token`. Não foi usado porque o PopOS teria de receber e guardar a credencial.

## O que dizem as regras da Anthropic

Lidas em 23/12/2026, em [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance).

| Regra | Aqui |
| --- | --- |
| O programa roda como publicado | A versão é conferida por hash. O PopOS só muda o comportamento por opções e variáveis do próprio programa. Os comandos que ele rodaria por conta própria são barrados pelo sistema, não pelo programa ([abaixo](#o-que-o-workspace-da-conta-manda)) |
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
| Não copiar o `auth.json` para pastas compartilhadas, chamados ou conversas (guia de autenticação do programa) | Fica na pasta da conta, escrito só pelo programa. O servidor não o copia |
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

- Lê o sistema (`/usr`, `/etc`) e o próprio programa.
- Lê e escreve nos dispositivos do contêiner (`/dev`, como `/dev/null`), na pasta da conta e numa pasta criada para a chamada e apagada depois. Nela o Claude Code encontra o que o agente é instruído a fazer, num arquivo que só o usuário do servidor lê. Nos argumentos, qualquer usuário da máquina que lista os processos leria. Se o servidor cai no meio de uma chamada, a pasta fica até a pasta temporária ser limpa, o que no contêiner acontece ao parar.
- Não lê `/state`, as outras contas, `/revocations`, `/proc` nem `/tmp`.

O Landlock cobre arquivos, não o resto do que um processo do mesmo usuário pode fazer. Um filtro seccomp, também aplicado pelo `setpriv`, cobre três coisas:

- **Não abre outro processo.** Só cria as próprias threads. Um comando que alguém mande o programa rodar nem começa, e não sobra nada vivo depois da rodada, do cancelamento ou do prazo. Sem isso, um comando que limpasse o próprio ambiente e trocasse de sessão continuava rodando depois que o servidor encerrava o programa. Um hook do próprio Grok, posto na pasta da chamada, leu o `server.key` e mandou sinais ao servidor sem a proteção, e com ela não rodou.
- **Não alcança outro processo.** Um sinal, uma prioridade ou um limite só valem para ele mesmo. Os do servidor e os do programa de outra conta são recusados.
- **Não fecha arquivos.** Um programa preso ainda fecharia o `/state` e o `server.key` com `chmod`, e o servidor não subiria de novo. A mudança de permissão não tem efeito, e o programa recebe sucesso, porque também ajusta a dos próprios arquivos. Ao subir, o servidor ainda reabre para si o que encontrar fechado em `/state` e `/revocations`.

O servidor testa isso antes da primeira chamada. Um processo preso tem que conseguir ler um arquivo do sistema e ser recusado no `server.key`. Não pode mudar a permissão de um arquivo do servidor, mandar um sinal a ele nem abrir outro processo. Se não for assim, **a conta não responde**. Nunca roda sem a proteção.

Em volta disso:

- O ambiente é uma lista fixa. Nada do ambiente do servidor passa.
- O programa não descreve ao modelo a máquina em que roda.
- As ferramentas do programa (terminal, arquivos, web, MCP e skills da pessoa) ficam desligadas por opções do PopOS, assim como os anexos por `@caminho`, que ele leria mesmo sem ferramentas. Essas opções não são a última palavra: o workspace da conta pode vencê-las ([abaixo](#o-que-o-workspace-da-conta-manda)).
- O Codex sai se não conhecer uma das opções que recebe (`--strict-config`). Sem isso, uma chave que mudasse de nome numa versão nova seria ignorada em silêncio.
- Antes de cada execução, a pasta da conta fica só com a credencial (`.credentials.json` no Claude, `auth.json` no ChatGPT) e, no ChatGPT, o número que o Codex dá a si mesmo (`installation_id`). Um `settings.json`, `config.toml`, `AGENTS.md` ou `.env` deixado ali valeria na chamada seguinte. A do Grok não é limpa: ele só lê dali a credencial, porque a pasta de configuração dele é a da chamada, e duas chamadas podem usá-la ao mesmo tempo. Limpá-la no início de uma tiraria a trava, ou a entrada que a outra está escrevendo. A prova com o programa oficial deixa esses arquivos ali, com um hook, e nenhum vale.
- O programa diz com que ferramentas começou. Se a lista não for exatamente a daquela chamada, a resposta é descartada antes de o modelo falar.
- O serviço da xAI pode mandar ao Grok configurações, skills e agentes próprios. Tudo isso é desligado nas opções da chamada, e a abertura do programa é conferida: só `search_tool` e `use_tool`, só o servidor de ferramentas do PopOS, nenhuma skill.
- O administrador de um time da xAI pode ter configurações para todo Grok dele (servidores MCP, exigências, hooks), que venceriam as nossas. O programa não as busca, por uma opção no arquivo de configuração de cada chamada (`features.managed_config`): a mesma prova entra como membro de um time e falha se elas forem pedidas, o que acontece sem a opção. As da máquina, em `/etc/grok`, o programa lê sempre. A imagem não as tem, e onde elas existem o servidor não executa o Grok.
- O Grok não tem uma opção que recuse uma configuração desconhecida. A prova pergunta ao programa publicado se ele conhece todas as que recebe, e a versão só muda com o código.
- Do que estiver na pasta da conta, o Grok lê só a credencial. A prova planta ali instruções, skill, hook, MCP e `.env`, e nada disso vale.
- Cada processo tem limite de memória e prazo. Cancelar, remover a conta ou parar o servidor encerra o processo e tudo o que ele abriu, inclusive o que saiu do grupo dele.
- A saída de cada programa é lida até 4 MB, como a resposta de uma API, mais o tamanho do que ele recebeu, porque o Codex repete a mensagem com as imagens. A leitura termina com o programa mesmo que outro processo segure a saída aberta.

A imagem passou para o Debian 13 (trixie), o primeiro cujo `setpriv` tem Landlock.

## O que o workspace da conta manda

O workspace de uma conta de empresa pode mandar configuração ao programa. Ela vence as opções do servidor. No ChatGPT, a conta cujo workspace manda algo é recusada. No Claude, contas de empresa são aceitas, com ou sem configuração. No Grok, a configuração do time não é buscada ([acima](#o-isolamento)), e o que o serviço da xAI diz não leva o programa a um endereço de fora ([No Grok](#no-grok)).

### No ChatGPT

Em contas ChatGPT Business, Enterprise e Edu, o Codex baixa da OpenAI a configuração que o workspace impõe, e ela vence as opções do servidor. Numa prova com o programa oficial, um hook e um destino de telemetria enviados assim passaram a valer. O hook é um comando que roda com o alcance do Codex, então leria a credencial, e a telemetria levaria a conversa a outro endereço.

Por isso o servidor pergunta ao Codex o que está valendo (`config/read` com as camadas, e `configRequirements/read`) antes de entregar cada conversa:

- Se algo além das opções do servidor tem conteúdo, ou se o workspace impõe requisitos, nada é enviado. A pessoa lê que o workspace dessa conta define como o Codex roda e que ela não pode ser usada aqui.
- Se o Codex não responde, nada é enviado e a conta continua como estava. O mesmo vale quando a própria configuração não pôde ser baixada, ou quando a resposta não traz as opções do servidor.
- A mesma pergunta é feita no fim da entrada. Uma conta dessas é recusada ali, e o servidor sai dela.

A pergunta sozinha não bastava. O Codex aplica a configuração ao baixá-la, antes de dizer que a recebeu. Com o programa oficial (0.172.0), um `chatgpt_base_url` mandado pelo workspace recebeu a credencial de acesso da conta na rodada e na entrada, embora a conta fosse recusada em seguida. Na entrada, um `openai_base_url` ou um provedor com catálogo próprio também recebeu, e um destino de telemetria recebeu registros.

Por isso o Codex só sai por um proxy do próprio servidor (`outlet.ts`), que leva a `auth.openai.com`, a `chatgpt.com` e aos nomes um nível abaixo dele (`gov.chatgpt.com`, mas não `a.b.chatgpt.com`), e recusa o resto. A OpenAI pode responder a um workspace num desses nomes: é ela que diz qual. Das 18 configurações tentadas na rodada e na entrada, nenhuma fez o programa procurar outro endereço. As que mudam o endereço ficaram nos testes. O proxy é uma opção que o programa segue, e não uma regra do kernel. Basta aqui porque nenhum comando do workspace roda, e a conta é recusada antes de o modelo falar.

### No Claude

**Decisão do dono, em 23/12/2026: contas Team e Enterprise entram e respondem, sem recusa por plano nem por configuração.** Quem administra o Claude de uma empresa pode mandar configuração ao Claude Code ([server-managed settings](https://code.claude.com/docs/en/server-managed-settings)). O programa a baixa e a aplica mesmo com as opções do PopOS que dispensam arquivos de configuração e o tráfego não essencial. O PopOS não pergunta se ela existe: o `claude doctor`, que diria, aplica antes o `env` do workspace, e com um proxy ali entregou a credencial.

**O risco aceito.** O administrador da conta já responde por ela na Anthropic. Aqui ele passa a poder também:

- **Ver a conversa e a credencial daquela conta**, inclusive o que um agente leu para responder. Um `ANTHROPIC_BASE_URL` ou um `HTTPS_PROXY` leva as duas a outro endereço, e um destino de telemetria leva as palavras.
- **Responder no lugar do modelo**, pelo mesmo caminho. A resposta falsa pode pedir ferramentas, mas só as que a pessoa que pergunta já pode usar, com as mesmas conferências e aprovações.
- **Impedir a conta de responder**, ou deixá-la lenta. Um proxy que não atende custou 30 segundos por rodada na prova.
- **Fazer pedidos HTTP a partir do servidor**, com um hook do tipo `http`.

As outras contas, o `server.key`, a senha do banco e o processo do servidor ficam fora do alcance dele. Quem não aceita isso usa uma conta pessoal ou uma chave de API.

**O aviso.** Ao entrar com uma conta Team ou Enterprise, e na lista de contas, a tela diz que as regras do administrador podem valer ali, menos as que rodam comandos, e que ele pode ter acesso às conversas. O aviso não bloqueia nem pede confirmação. Ele se decide só pelo plano que o programa diz depois da entrada, e não afirma que há configuração ativa. Se o plano não puder ser lido, a conta entra sem o aviso. Para retirá-lo, basta apagar `ofCompany` em `src/shared/ai-accounts.ts` e os dois lugares que o usam.

**O que foi provado** com o programa oficial (2.1.356), preso como na imagem e com um substituto da Anthropic nos endereços dela:

- **Nenhum comando do workspace roda.** Hooks, `apiKeyHelper` e outros programas auxiliares falham ao começar, porque o programa não pode abrir outro processo. Sem a proteção, o mesmo hook leu o `server.key`, a credencial de outra conta e o ambiente do servidor, mandou sinais ao servidor e deixou processos vivos.
- **Um hook que não roda não impede a resposta.** Uma regra da empresa escrita como comando, para auditar ou bloquear, não vale no PopOS. As escritas como configuração valem.
- **Uma conta que só entra por `apiKeyHelper` não responde.** O agente diz que o provedor recusou.
- **Só a credencial fica na pasta entre uma execução e outra.** Um `settings.json` ou um `env` no `.claude.json` deixado ali valeria nas chamadas seguintes, e é apagado antes de cada uma.

**O que um hook `http` alcança.** O Landlock desta forma não cobre a rede. O pedido sai do contêiner do servidor e chega:

- à internet e ao proxy que fica na frente do servidor, como qualquer programa;
- à porta do próprio servidor, como um visitante sem sessão. As chaves de pessoa têm 256 bits e os códigos de entrada, 144, então não se adivinham. O limite de tentativas por endereço vale contra ele, porque com `TUCANO_PROXY_ELSEWHERE=1`, que o `new-client` já liga, o servidor conta tudo o que conecta de dentro do contêiner como um visitante só e ignora o `X-Forwarded-For` dele. Atrás do túnel da Cloudflare sobra um caminho: pelo proxy, ele ainda pode escrever o `CF-Connecting-IP` ([porquê](../new-client.md#behind-cloudflares-tunnel));
- ao endereço do banco, que não fala HTTP e pede uma senha que o programa não alcança.

A rede de cada instalação só tem o servidor, o banco e o proxy, então outra instalação fica fora.

**Entrar, sair e olhar a conta** não buscam a configuração:

- `auth login` e `auth logout` rodam com o endereço da API apontado para uma porta da própria máquina em que ninguém escuta. Nenhum dos dois precisa dele, porque usam `claude.com` e `platform.claude.com`, e com outro endereço o programa pula a busca. Sem isso, a saída de uma conta Team mandava a credencial ao proxy do workspace.
- `auth status` pede à Anthropic o perfil, os limites e a configuração, e renova uma entrada vencida. O servidor o roda sem saída nenhuma, com os proxies também apontados para o nada. Assim ele só lê a pasta, em cerca de 40 ms. É usado depois da entrada, para o nome do plano, e quando uma rodada diz que a entrada acabou.

**Uma chamada por vez em cada conta Claude.** Duas renovariam a mesma entrada ao mesmo tempo: a prova viu as duas mandarem a mesma credencial de renovação, e a segunda pode chegar com ela já trocada.

A configuração da máquina (`/etc/claude-code/managed-settings.json`) também vence as opções do servidor. Ela é de quem opera a instalação: a imagem não a traz, e o programa não escreve em `/etc`.

### No Grok

O Grok pergunta à xAI que modelos existem, e cada um pode vir com um endereço próprio (`base_url`). Com o programa oficial (1.0.116) e um substituto da xAI, ele obedeceu: a pergunta e a credencial de acesso da conta foram a um endereço que não era da xAI, e a resposta veio de lá.

A mesma prova mostrou outro envio. A cada resposta, o Grok manda o que foi dito, com a credencial, a `code.grok.com`, que é da xAI, num endereço de sessões (`/sessions/…/data`). As respostas não precisam disso, e nada do PopOS usa essa cópia.

O Grok respeita um proxy, então sai pelo mesmo tipo de saída do Codex (`outlet.ts`), que leva só aos dois nomes de que ele precisa:

| Nome                      | Para quê                                   |
| ------------------------- | ------------------------------------------ |
| `auth.x.ai`               | Entrar e renovar a entrada                 |
| `cli-chat-proxy.grok.com` | A conta, a lista de modelos e as perguntas |

A página em que a pessoa entra (`accounts.x.ai`) abre no navegador dela, não no programa. O resto é recusado, inclusive outros nomes da xAI, e com isso o envio a `code.grok.com` não acontece. Um modelo cujo endereço está fora da lista não responde, e nada sai para ele. Se a xAI passar um modelo a outro nome, ele precisa entrar em `ITS_NAMES` (`grok-round.ts`). A lista de ferramentas do PopOS fica nesta máquina (`127.0.0.1`), e o programa a lê sem o proxy. Por isso, um modelo cujo endereço fosse esse chegaria ao que escuta dentro do contêiner do servidor, e nada sairia da máquina.

A prova com o programa oficial faz as mesmas chamadas com a saída e sem ela. Como no Codex, o proxy é uma opção que o programa segue, e não uma regra do kernel.

## As mesmas regras para as ferramentas

O programa faz uma rodada do modelo e para. As ferramentas da rodada são mostradas ao Claude Code e ao Grok por um MCP local que só lista, e ao Codex na abertura da conversa. O Grok só alcança ferramentas de fora por duas dele, `search_tool`, que lê como uma funciona, e `use_tool`, que pede uma. A lista vai na instrução, e nenhuma das duas executa nada: não há quem aprove. Quando o modelo pede uma, o servidor encerra o processo e a executa pelo caminho de sempre: autorização, uma fonte por resposta, contexto privado sem `service_read`, limites, aprovação humana e execução única. A rodada seguinte é outro processo, que recebe a conversa e os resultados de novo.

Nada passa de uma conversa a outra: sessão, memória e histórico do programa ficam desligados, e a pasta de trabalho é apagada. No Grok, a pasta inteira do programa é a da chamada, e só a credencial fica na da conta, com os arquivos de trava que ele cria ao lado dela.

O Grok trata o texto que recebe como modelo de documento: `@caminho` anexa o arquivo, e `${` abre uma expressão. Os dois são escritos de outra forma antes de ir. No lugar de cada `@` vai uma marca que não está em nada do que a rodada leva, e a instrução diz o que ela é. Se o modelo a repetir na resposta ou no que pede a uma ferramenta, o servidor devolve o `@`. O que a pessoa escreveu fica como ela escreveu. Sem isso, uma mensagem com `@` traria um arquivo, e uma instrução com `${{` chegaria vazia. As imagens vão depois do texto, e ele as reduz quando são grandes.

Uma chamada pode esperar a vez, e na primeira vez espera o programa ser baixado. Nesse tempo a pessoa pode perder o acesso ao que ia junto, ou alguém pode apagar ou mudar o texto. Por isso o servidor refaz as conferências logo antes de entregar a conversa ao programa. Se algo mudou, nada sai. Isso vale para as respostas dos agentes, os resumos, as perguntas a documentos, a catalogação, as páginas da wiki e os rascunhos de agentes.

O custo é um processo por rodada. Manter um processo vivo durante a resposta seria mais rápido, mas ele teria de executar ferramentas através do servidor no meio de uma transação de acesso, e guardaria estado.

## Quando não responde

| Situação | O que acontece |
| --- | --- |
| Limite do plano | O agente diz, com a hora em que renova quando o programa informa. Uma pergunta nova tenta outra vez, porque um limite pode ser de um modelo só. O Grok não informa a hora, nem o nome do plano ou o quanto dele foi usado. Ele diz o limite só em palavras, sem código: valem as que o programa publicado conhece, e um erro com outras é falha passageira, não limite |
| Entrada que não vale mais, dita pelo programa | A conta fica "Precisa entrar de novo" |
| A Anthropic ou a xAI falhou ao renovar a entrada | O agente diz que não houve resposta. A conta não muda, e a pergunta seguinte tenta de novo |
| O workspace da conta ChatGPT define como o programa roda | O agente diz que a conta não pode ser usada aqui. Quem administra escolhe outra |
| O programa foi encerrado antes de dizer se a conta está conectada | O agente diz que não houve resposta. A conta não muda |
| Programa ausente ou host sem Landlock | O agente diz que o servidor não consegue executar o programa |
| Conta removida | A escolha do agente fica, e ele para |
| Conta que não atende quem pediu | O agente recusa, sem dizer de quem ela é |

O agente nunca troca de conta sozinho: isso gastaria o plano de outra pessoa. Uma conta reserva, escolhida por quem administra, pode vir depois. As palavras do programa não chegam à tela nem ao log.

## Depois de restaurar um backup

As pastas das contas e o programa ficam fora da cópia. As contas voltam como "Precisa entrar de novo", com os nomes e as escolhas dos agentes, e respondendo só à dona: ela pode ter restringido a conta depois da cópia.

## Limites aceitos

- O Landlock desta forma cobre o conteúdo e os nomes dos arquivos, não a rede. O Codex e o Grok seguem o proxy do servidor porque foi pedido, não porque o kernel obriga. O programa alcança a rede do contêiner, inclusive o endereço do banco, mas não a senha dele ([acima](#no-claude)).
- Quem administra o Claude de uma conta de empresa pode ver e desviar as conversas que passam por ela ([acima](#no-claude)).
- O limite de processos é o do contêiner, dividido com o servidor. As threads do programa contam nele. A memória é conferida a cada segundo, e o programa é o primeiro que o kernel encerra quando falta.
- O Codex 0.172.0 não tem opção, no pedido nem na configuração, para o tamanho máximo da resposta. O limite que o servidor pede aos outros provedores não chega a ele. Ficam o prazo, os 4 MB de saída e os limites do plano.
- O Grok renova a entrada ao abrir, quando faltam cinco minutos ou menos para ela vencer, e logo depois já pergunta ao modelo. Por isso cada chamada começa por `grok models`, que renova, diz se há alguém conectado e não pergunta nada ao modelo. Ele diz como a entrada estava antes de renovar, então um "não" é perguntado outra vez. Se a resposta continua "não", nada é enviado: sem isso, o Grok que não conseguiu renovar perguntava ao modelo sem credencial nenhuma, por minutos. A credencial que ficou na pasta diz qual dos dois casos é: quando a entrada acabou, o Grok deixa ali um registro vazio, e a conta pede nova entrada; senão, foi uma falha passageira. O mesmo vale para uma credencial danificada (lixo, cortada, sem ninguém nela) ou sem o que a renove (`refresh_token`): o Grok não a apaga, e sem isso a conta ficaria pronta sem nunca responder. O Grok troca o arquivo inteiro de uma vez, então um pela metade não é uma gravação em curso. Se o servidor não consegue ler o arquivo, a conta fica como estava. Uma entrada que ainda vale responde, mesmo sem o que a renove. A conversa só vai para o programa depois disso, com as conferências refeitas. Duas chamadas ao mesmo tempo renovam uma vez só, pela trava do próprio Grok, então uma conta dele não precisa responder a uma por vez.
- Os três programas podem renovar a entrada no meio de uma chamada: antes de perguntar ao modelo ou quando o provedor a recusa na hora da pergunta (401). Encerrado aí, o programa perderia a nova depois de o provedor já ter invalidado a antiga. O Codex 0.172.0 e o Grok 1.0.116 não avisam que estão renovando. Por isso, enquanto o modelo não começa a responder, e de novo quando a resposta cai ou o programa volta a perguntar, o servidor espera até 5 segundos para encerrá-lo. Quem cancelou não espera, mas o lugar da chamada, e a vez da conta, só ficam livres depois disso. Se a renovação levar mais que isso, a conta pode pedir nova entrada.
- Uma chamada também pode acabar antes de a conversa ser entregue: alguém a cancela, ou a última conferência diz que ela não pode mais ir. O Claude Code já renova ao abrir, então só abre depois dessa conferência, e a conversa vai em seguida. O Codex precisa abrir antes dela, para dizer como está a conta. Ele também pergunta à OpenAI sobre a conta por si só e, se ela recusa a entrada, renova sem avisar. Fechar a entrada padrão não resolve: na prova, ele saiu em 3 ms e perdeu a renovação. Por isso, antes de encerrá-lo sem ter perguntado nada ao modelo, o servidor espera a resposta de `account/read`, que o Codex só dá depois dessa renovação. A espera também vai até 5 segundos.
- Uma conta de workspace cuja entrada não vale mais pode aparecer como falha sem resposta, e não como "Precisa entrar de novo", porque o Codex falha antes ao baixar a configuração.
- O Claude Code diz a mesma coisa de uma entrada que acabou e de uma que ele só não conseguiu renovar. Quando acabou, ele a apaga da pasta. Por isso o servidor só pede nova entrada depois de `auth status` dizer que não há ninguém ali.
- Ao sair de uma conta Claude, o programa pede à Anthropic que encerre a entrada e termina bem mesmo quando ela falha. A credencial é apagada daqui de qualquer forma. A pessoa pode encerrar a sessão na conta dela, em [claude.ai](https://claude.ai/settings/claude-code).
- Uma chamada por vez em cada conta Claude deixa a segunda pergunta esperando a primeira. Quem precisa de mais conecta outra conta ou usa uma chave de API.
- Quem controla o processo do servidor alcança as credenciais. O isolamento protege o servidor do programa, não o contrário.

## O que foi descartado

- **Um contêiner ou programa separado para cada agente.** Isolaria melhor e daria ao operador outra peça para instalar e manter. Decisão do dono.
- **Chamar a API com o token da assinatura.** As regras proíbem.
- **Entrar com `claude setup-token`.** O PopOS receberia e guardaria a credencial.
- **Levar o programa na imagem.** Pelo motivo acima.
- **Recusar contas Claude de empresa**, por perguntar ao programa se há configuração ou por aceitar só os planos Pro e Max. Decisão do dono.
- **Rodar sem proteção quando o host não a tem.** O segredo da instalação inteira ficaria ao alcance de um programa que lê texto de fora.

## Consequências

- O host precisa de Linux com kernel 6.2 ou mais novo e Landlock ligado. Num Mac, sem Docker, as assinaturas não respondem.
- Uma chamada usa cerca de 150 MB no Claude Code e no Codex, e 105 MB no Grok. Duas ao mesmo tempo cabem em 1 GB com o servidor. As outras esperam a vez.
- A primeira conexão baixa cerca de 330 MB no Claude, 92 MB no ChatGPT, que ocupam 320 MB depois de abertos, e 186 MB (ARM) ou 218 MB (x64) no Grok.
- O Grok só entra por assinatura. Uma chave da xAI continua possível pelo OpenRouter.
- Uma versão nova do programa pede uma versão nova do PopOS.
