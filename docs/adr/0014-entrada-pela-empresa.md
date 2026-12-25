# Entrada com a conta da empresa

**Decisão de 24/12/2026.** O dono conecta à instalação o provedor de identidade da empresa, por [OpenID Connect](https://openid.net/specs/openid-connect-core-1_0.html). Cada pessoa que já está dentro vincula a conta que tem lá e passa a poder entrar com ela. Quem recebeu um convite pode aceitá-lo com essa conta, que já nasce vinculada. Os outros jeitos de entrar continuam valendo. Sem provedor conectado, nada muda.

Como configurar está em [Conta da empresa](../server.md#signing-in-with-the-companys-account).

## De quem é cada conta

- **Só a própria pessoa vincula a conta dela, já dentro daqui ou ao aceitar um convite.** O vínculo guarda o emissor e o identificador que o provedor dá à pessoa (`iss` e `sub`), que o padrão garante únicos e estáveis.
- **O e-mail que o provedor informa não vincula nem abre a conta de ninguém que já está aqui.** Ele pode mudar de dono, e há provedores que deixam a pessoa escrever qualquer endereço no perfil. Serve para mostrar à pessoa qual conta ela vinculou, para [escolher um convite](#aceitar-um-convite) e para recusar um convite a quem já está aqui, e só quando o provedor diz que confirmou o endereço (`email_verified`). Sem isso aparece o nome de usuário de lá ou, na falta dele, o nome.
- **Uma conta, uma pessoa.** Quem tenta vincular a conta que já é de outra lê isso, e nada muda.
- Suspender mantém o vínculo reservado, e a conta volta a abrir depois da reativação. Remover, sair ou apagar os dados libera. Restaurar uma cópia apaga o provedor e todos os vínculos, como já faz com os e-mails e as chaves.
- **Quem manda no provedor consegue entrar como quem vinculou.** É da natureza desse tipo de entrada. Por isso só o dono conecta, troca ou desliga, e o histórico da equipe registra.

## A ida e a volta

O servidor usa o fluxo de código com PKCE (`S256`), `state` e `nonce`, com segredo do aplicativo quando o provedor dá um. Do ID token confere a assinatura, só com algoritmos de chave pública, o emissor, o destinatário, o `nonce` e a validade. O emissor que o provedor diz ser tem de ser o que o dono digitou.

O navegador leva o estado da ida num cookie de 10 minutos, cifrado pelo servidor. **O banco não guarda nada antes de alguém provar quem é**, então um estranho que começa mil entradas não enche tabela nenhuma. O cookie é `SameSite=Lax`, ao contrário dos outros da entrada, porque quem manda o navegador de volta é a página do provedor. Ele some na primeira volta, dê certo ou não. Sem ele, ou com o `state` errado, o servidor nem fala com o provedor.

A chave do aparelho nasce na mesma transação que confere se a pessoa pode entrar, como no [código por e-mail](0013-entrada-por-e-mail.md#o-código). Uma ida que começou antes de uma suspensão não abre nada depois da reativação.

## Vincular pede um sim

O navegador pode estar com a conta de outra pessoa aberta no provedor: um computador emprestado, ou alguém de má-fé que entrou lá antes. Se a volta vinculasse direto, essa outra pessoa ganharia a conta daqui. Por isso são três exigências:

1. **Um bilhete que só a página de quem já entrou recebe.** Vale 2 minutos e só naquele aparelho. Outro site não consegue começar um vínculo.
2. **A mesma pessoa, no mesmo aparelho, na ida e na volta.**
3. **Uma página que mostra qual conta voltou e espera a pessoa confirmar.** Ela vale o que vale o nome que o provedor dá: onde cada um escreve o próprio nome de usuário, alguém pode imitar o de outra pessoa.

## Aceitar um convite

O convite aberto pelo link tem também o botão da conta da empresa. Pela página de entrada dá na mesma, porque o convite que vai por e-mail não leva link: a conta que ninguém vinculou, mas tem o e-mail de um convite aberto, é recebida por ele.

Na volta, a pessoa lê quem a chamou e qual conta vai abrir a dela dali em diante, confere o nome e confirma. Só então o servidor escreve alguma coisa, tudo na mesma transação: a pessoa, as equipes do convite, o vínculo e a chave do aparelho.

- **O convite com e-mail serve só à conta que tem esse e-mail confirmado pelo provedor.** Encaminhado, não serve a mais ninguém por este caminho. O e-mail do provedor só escolhe um convite que alguém daqui já tinha feito para aquele endereço. O endereço passa a ser o da pessoa, como depois de um [código por e-mail](0013-entrada-por-e-mail.md): os outros convites feitos para ele são cancelados.
- **O convite sem e-mail serve a quem tem o link**, como já servia. Recusar só levaria a pessoa ao formulário ao lado. O e-mail que o provedor confirma não é guardado: serve só para ver que ele não é de alguém daqui.
- **Conta ou endereço confirmado que já é de alguém daqui não aceita convite nenhum.** Quem já vinculou a conta só entra, e o convite continua valendo. Quem ainda não vinculou entra do jeito de sempre e vincula em **Pessoas e papéis**, em vez de virar duas pessoas. Quem está suspenso lê o mesmo que uma conta errada, e não volta com outro nome por este caminho.
- **O código do convite só é conferido depois que a pessoa volta do provedor.** Quem inventa códigos não descobre nada na ida, e na volta cada convite que não vale conta como palpite.
- **O convite aceito é o que a página mostrou.** Quem veio pela página de entrada é recebido pelo convite mais novo daquele e-mail, e ele pode mudar enquanto a pessoa lê: alguém cancela um e faz outro, com outro papel. Por isso a página diz sempre quem chama e com que papel a pessoa entra. Se na hora do sim o convite é outro, nada é gravado e ela volta com os dados do novo, um aviso, que fica enquanto a pessoa acerta o nome, e os campos como ela os deixou. O prazo continua o da primeira página. Pelo link, o convite é sempre o do link.
- **A página do nome vale 30 minutos, uma vez e só naquele navegador.** Metade da prova está na página e metade num cookie `SameSite=Strict`. O convite, a conta e o provedor são conferidos de novo na hora do sim. Dois cliques seguidos põem uma pessoa só para dentro: por 10 segundos, contados do sim que vinculou a conta, qualquer página do nome ainda válida daquela mesma conta também abre, seja o segundo clique, outra aba ou outro navegador. Elas param de abrir quando a pessoa já tem cinco chaves feitas desde o vínculo, contando a primeira. Contam as que ainda valem: quem remove aparelhos nesses 10 segundos abre lugar para outras, e nunca há mais de cinco vivas. Se o relógio do servidor for acertado para trás, os 10 segundos valem para os dois lados daquele sim, e a conta das chaves continua. Fora disso nenhuma página cria outra chave, e a pessoa entra passando pelo provedor, como em qualquer outro dia.
- **Quem passa das cinco, ou dos 10 segundos, é levado ao provedor, e isso não conta como palpite.** Só chega aqui uma página ainda válida de uma conta já vinculada, de quem ainda pode entrar. Numa rede lenta, cada novo clique cancela o anterior, e quem segura Enter pode gastar as cinco, ou passar do prazo, sem que nenhuma chegue ao navegador. Se contasse, o endereço dela ficaria barrado também para o convite de um colega. A resposta é uma página que segue sozinha para o provedor, e não um redirecionamento: a política das páginas daqui (`form-action 'self'`) faz o navegador parar um formulário que acaba em outro site.

O formulário do convite, só com o nome, segue como era. Até a instalação poder exigir a conta da empresa, quem tem o link de um convite com e-mail ainda entra por ele.

O Microsoft Entra não costuma mandar `email_verified`. Nesse caso o convite com e-mail é recusado por este caminho, e o sem e-mail funciona.

## O que a página diz

Conta que ninguém vinculou, conta de pessoa suspensa e conta de pessoa removida recebem a mesma página. Ela não repete o e-mail da conta nem diz se a pessoa existe. A página de quem abriu um convite que não é para aquela conta não diz para quem ele é, nem quem o fez.

Quando o provedor falha, a página diz só se vale tentar de novo ou se é preciso avisar o dono. As palavras do provedor não aparecem, porque podem levar o que foi mandado a ele. O log leva só o tipo da falha.

## Com quem o servidor fala

O endereço do provedor passa pela mesma barreira dos [conectores](0011-conectores-remotos.md): só `https`, nada da rede interna sem `TUCANO_CONNECTOR_INTERNAL_ORIGINS`, resposta com tamanho e tempo limitados. O segredo do aplicativo fica cifrado com a chave do servidor, preso ao emissor e ao id do aplicativo, e não volta para nenhuma tela. **Quem troca o endereço precisa digitar o segredo de novo**, para que o antigo nunca vá a outro lugar.

Trocar de emissor ou de aplicativo (o Client ID) desfaz os vínculos. O identificador de um provedor não quer dizer nada em outro, e há provedores, como o Microsoft Entra, que dão à mesma pessoa um identificador diferente em cada aplicativo. Trocar só o segredo mantém tudo.

Vinte códigos inventados em 10 minutos, vindos de um endereço, fecham esta porta para ele por 10 minutos. As outras portas seguem abertas. A volta conta antes de o servidor falar com o provedor, para que muitas ao mesmo tempo não passem do limite, e só continua contada quando pode ter sido palpite: um código que o provedor não confirma ou um convite que não vale. A página que pede o nome conta junto com o formulário do convite, com todo erro dela contado, menos o de quem já entrou e só repetiu o sim, e por isso nunca fecha a entrada de quem já está aqui.

## O que ainda falta

- **Desligar a pessoa no provedor não a tira daqui.** Os aparelhos em que ela já entrou continuam dentro. Até a instalação poder exigir essa entrada, com prazo, quem sai da empresa precisa ser [suspenso](../postgres-suspension.md) ou removido aqui.
- Exigir essa entrada na instalação, com uma volta para o dono que fique registrada.
- Vincular e entrar pelo app de mesa. Hoje ele diz para abrir o navegador.

## O que foi descartado

- **Vincular sozinho pelo e-mail igual.** Vira tomada de conta em qualquer provedor que não confere o endereço.
- **Entrar pelo convite direto na volta, sem uma página.** O navegador pode estar com a conta de outra pessoa aberta no provedor, e o convite de uma seria gasto pela outra.
- **Aceitar o e-mail sem `email_verified` por ser de um provedor conhecido.** O servidor teria de saber quais provedores conferem o endereço, e em que configuração.
- **Guardar a ida no banco.** Um estranho encheria a tabela, ou gastaria um limite que é de todos.
- **Um bloco por provedor (Google, Microsoft, Okta).** Todos falam OpenID Connect, e o servidor descobre os endereços sozinho a partir do emissor.
- **SAML e LDAP.** Nenhuma empresa pediu, e os provedores mais usados têm OpenID Connect.
