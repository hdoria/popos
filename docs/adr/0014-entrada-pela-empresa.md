# Entrada com a conta da empresa

**Decisão de 24/12/2026.** O dono conecta à instalação o provedor de identidade da empresa, por [OpenID Connect](https://openid.net/specs/openid-connect-core-1_0.html). Cada pessoa que já está dentro vincula a conta que tem lá e passa a poder entrar com ela. Os outros jeitos de entrar continuam valendo. Sem provedor conectado, nada muda.

Como configurar está em [Conta da empresa](../server.md#signing-in-with-the-companys-account).

## De quem é cada conta

- **Só a própria pessoa vincula a conta dela, já dentro daqui.** O vínculo guarda o emissor e o identificador que o provedor dá à pessoa (`iss` e `sub`), que o padrão garante únicos e estáveis.
- **O e-mail que o provedor informa não vincula nem procura ninguém.** Ele pode mudar de dono, e há provedores que deixam a pessoa escrever qualquer endereço no perfil. Serve só para mostrar à pessoa qual conta ela vinculou, e só quando o provedor diz que confirmou o endereço (`email_verified`). Sem isso aparece o nome de usuário de lá ou, na falta dele, o nome.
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

## O que a página diz

Conta que ninguém vinculou, conta de pessoa suspensa e conta de pessoa removida recebem a mesma página. Ela não repete o e-mail da conta nem diz se a pessoa existe.

Quando o provedor falha, a página diz só se vale tentar de novo ou se é preciso avisar o dono. As palavras do provedor não aparecem, porque podem levar o que foi mandado a ele. O log leva só o tipo da falha.

## Com quem o servidor fala

O endereço do provedor passa pela mesma barreira dos [conectores](0011-conectores-remotos.md): só `https`, nada da rede interna sem `TUCANO_CONNECTOR_INTERNAL_ORIGINS`, resposta com tamanho e tempo limitados. O segredo do aplicativo fica cifrado com a chave do servidor, preso ao emissor e ao id do aplicativo, e não volta para nenhuma tela. **Quem troca o endereço precisa digitar o segredo de novo**, para que o antigo nunca vá a outro lugar.

Trocar de emissor ou de aplicativo (o Client ID) desfaz os vínculos. O identificador de um provedor não quer dizer nada em outro, e há provedores, como o Microsoft Entra, que dão à mesma pessoa um identificador diferente em cada aplicativo. Trocar só o segredo mantém tudo.

Vinte códigos inventados em 10 minutos, vindos de um endereço, fecham esta porta para ele por 10 minutos. As outras portas seguem abertas. A volta conta antes de o servidor falar com o provedor, para que muitas ao mesmo tempo não passem do limite, e é descontada se deu certo, se o provedor está fora do ar ou se não aceitou o próprio aplicativo.

## O que ainda falta

- **Desligar a pessoa no provedor não a tira daqui.** Os aparelhos em que ela já entrou continuam dentro. Até a instalação poder exigir essa entrada, com prazo, quem sai da empresa precisa ser [suspenso](../postgres-suspension.md) ou removido aqui.
- Aceitar um convite com a conta da empresa.
- Exigir essa entrada na instalação, com uma volta para o dono que fique registrada.
- Vincular e entrar pelo app de mesa. Hoje ele diz para abrir o navegador.

## O que foi descartado

- **Vincular sozinho pelo e-mail igual.** Vira tomada de conta em qualquer provedor que não confere o endereço.
- **Guardar a ida no banco.** Um estranho encheria a tabela, ou gastaria um limite que é de todos.
- **Um bloco por provedor (Google, Microsoft, Okta).** Todos falam OpenID Connect, e o servidor descobre os endereços sozinho a partir do emissor.
- **SAML e LDAP.** Nenhuma empresa pediu, e os provedores mais usados têm OpenID Connect.
