# Entrada por código de e-mail

**Decisão de 23/12/2026.** Quem abre o PopOS no navegador ou no app de mesa digita o e-mail, recebe um código de 6 dígitos e entra. Não há senha. Os links de convite e de uso único continuam valendo. O administrador da instalação precisa configurar um servidor SMTP. Sem ele, a página não oferece e-mail e diz como entrar.

Como configurar está em [E-mail](../server.md#signing-in-by-email). O app está em [app de mesa](../desktop-client.md#signing-in).

## De quem é cada e-mail

- **Só a própria pessoa define o e-mail da conta dela.** Ela digita o endereço nas configurações e confirma com o código que chega nele. Enquanto não confirma, nada muda.
- **Um administrador nunca escreve o e-mail de uma conta que já existe.** Se pudesse, bastaria pôr o próprio endereço na conta de um colega para entrar como ele.
- **O convite pode levar um e-mail.** Ele só serve para criar uma pessoa nova. Quem prova que lê aquela caixa aceita o convite, sem precisar do link. Quem entra pelo link continua não precisando provar e-mail nenhum, e nesse caso a conta nasce sem e-mail.
- **O convite aceito é o que a página mostrou.** Quem prova o endereço é recebido pelo convite mais novo feito para ele, e ele pode mudar enquanto a pessoa lê: alguém cancela um ou faz outro, com outro papel. A página diz quem convidou e com que papel a pessoa entra, e devolve com o nome qual convite era aquele. Se na hora do sim o convite é outro, nada é gravado, e a página volta com um aviso, com quem chama e o papel do novo, e com os campos como a pessoa os deixou. O aviso fica enquanto ela acerta o nome. Um sim que não diz qual convite foi mostrado, como o de uma página aberta antes desta versão, recebe a mesma resposta. Pelo link, o convite é sempre o do link. A [conta da empresa](0014-entrada-pela-empresa.md#aceitar-um-convite) segue a mesma regra.
- **Um endereço que já é de alguém não tem convite aberto.** Quando a pessoa confirma o endereço, ou entra por um convite feito para ele, os outros convites do mesmo endereço são cancelados, inclusive os vencidos, que poderiam ser renovados. Quando ela é removida ou sai, também. Sem isso, um segundo convite esquecido a traria de volta sozinha, no papel que ele desse. Os cancelamentos ficam no histórico da equipe.
- **Quem entra por link só cancela o que o autor do link poderia cancelar.** Abrir um link não prova o endereço. Se cancelasse tudo, um membro que pode convidar faria outro convite para o mesmo endereço, abriria o próprio link e derrubaria o convite de administrador feito pelo dono. Esse convite continua aberto até alguém provar o endereço ou o dono cancelar.
- **O servidor só conhece o endereço confirmado agora.** Se a pessoa entrou por link e nunca confirmou o e-mail, um convite aberto para ele, feito antes ou depois, continua valendo quando ela é removida. O mesmo vale para o endereço antigo de quem trocou de e-mail: um convite feito para ele depois da troca não é cancelado. Nos dois casos ela pode voltar por esse convite, no papel que ele der. Aceitamos esse risco. **Ao remover alguém, confira os convites abertos e cancele os que forem para um endereço dessa pessoa.**
- **Um endereço, uma pessoa.** Ele é guardado em minúsculas e só com caracteres ASCII, para que duas letras parecidas não virem a mesma conta. Pontos e sufixos (`ana+x@`) não são mexidos, porque cada provedor os trata de um jeito.
- **Na primeira vez e na troca, os outros aparelhos da pessoa mostram um aviso** até alguém responder. Um aparelho que estava fechado, ou que ainda não tinha aberto esta versão, avisa quando abrir. Quem fez a mudança e quem entrou depois dela não recebem aviso, nem em outra aba do mesmo navegador, nem quando a rede perde a resposta do código: o navegador guarda o endereço que a pessoa pediu nele e o prazo do código que ela digitou, até saber que valeu ou o aparelho sair da conta. Se ele sai antes de saber, esse navegador pode avisar a pessoa, uma vez, da mudança que ela mesma fez. Entre uma mudança e a leitura dela, o aviso que já estava na tela continua, sem dizer o endereço. Confirmar de novo o mesmo endereço não é troca: a data continua a mesma, e ninguém é avisado. Na troca, o endereço antigo também recebe um e-mail, que não diz qual é o novo.
- **O histórico da equipe registra que a pessoa confirmou ou trocou o e-mail, sem o endereço.**
- Suspender uma conta mantém o e-mail dela reservado. Remover libera. Restaurar uma cópia apaga todos, porque a cópia pode ter um endereço que a pessoa já trocou por ter perdido a caixa.

**O convite sai por e-mail** quando ele tem um endereço e a instalação tem `TUCANO_URL`. A mensagem diz o nome do produto, onde entrar e que um código vai chegar ali. Ela não leva o link do convite, que abre uma conta para quem o tiver. Também não diz quem convidou, o papel nem nada que alguém digitou: quem convida escolhe o destinatário, e um texto livre viraria spam em nome da empresa. Sem `TUCANO_URL`, ou com um endereço que só abre no próprio servidor (`127.0.0.1`, que o `docker-compose.yml` preenche, ou `localhost`), só o link existe, como antes. O link continua aparecendo para quem convida, com ou sem e-mail.

A lista de convites diz se a mensagem está saindo, se saiu ou se não deu para confirmar o envio. "Saiu" quer dizer que o servidor de e-mail aceitou, e não que alguém leu. "Envio não confirmado" vale para a que foi recusada, para a que o PopOS desistiu de mandar e para a que pode ter chegado: o servidor de e-mail às vezes aceita a mensagem e cai antes de responder. Gerar outro link manda de novo e cancela o anterior. A mensagem só vai se o convite ainda valer na hora do envio: cancelado, usado, vencido ou de um endereço que já é de alguém, ela é descartada. Cancelar, renovar ou usar o convite apaga a mensagem que ainda espera, e o endereço com ela.

Quem convida é avisado se o endereço já é de alguém da equipe. Isso conta a quem pode convidar que aquele endereço tem conta. Aceitamos, porque a alternativa é um convite que nunca vai funcionar e ninguém sabe por quê. A página pública não conta nada disso.

## O código

São 6 dígitos sorteados por `crypto.randomInt`. Vale 10 minutos, abre um aparelho só e aceita 5 tentativas.

O código só vale junto com um segredo de 256 bits que fica com quem pediu: num cookie do navegador, ou na memória do app. Quem lê o código por cima do ombro não o usa em outro lugar. O segredo muda a cada pedido e muda de novo quando o código é aceito e falta só dizer o nome. Assim, um segredo plantado no navegador de alguém não serve para entrar depois dela.

**Um pedido novo apaga o anterior do mesmo navegador, e não os de outros.** Se apagasse todos os do endereço, qualquer estranho que soubesse o e-mail de alguém impediria essa pessoa de entrar, pedindo códigos sem parar.

O banco guarda o hash do segredo e um HMAC do código com a chave do servidor (`server.key`). Um hash simples de 6 dígitos se desfaz em segundos por quem tem uma cópia do banco.

A chave do aparelho nasce na mesma transação que gasta o código e que confere se a pessoa pode entrar. Uma suspensão no meio do caminho ou termina antes, e o código não abre nada, ou vem depois, e leva a chave junto. Ela aparece em **Seus aparelhos**, como a dos links, e pode ser desconectada.

## O mesmo envio duas vezes

Quem clica duas vezes, ou segura Enter numa rede lenta, manda o mesmo formulário de novo, e o navegador abandona a primeira resposta, que trazia a chave. A pessoa já entrou, e a segunda resposta não pode ser uma recusa.

- **O mesmo sim, até 10 segundos depois do que entrou, recebe a mesma chave.** Vale para o código de quem já tem conta e para o nome de quem aceita um convite, na página e no app. Nasce uma pessoa e um aparelho só, por mais vezes que o envio se repita. Na [conta da empresa](0014-entrada-pela-empresa.md#aceitar-um-convite), cada repetição ganha outra chave, até cinco, e quem passa disso segue para o provedor. Aqui não haveria para onde seguir.
- **A chave não fica guardada para isso.** Ela sai, por HMAC com a chave do servidor, do segredo do pedido e do que foi dito: o código, ou o convite que a página mostrou. O banco só tem o hash dela, como o de todas. É a mesma ideia da mudança de um servidor para uma pasta (`src/server/folder-key.ts`).
- **Só o mesmo sim serve:** o mesmo segredo e o mesmo código ou convite. E só enquanto aquela chave ainda abre: quem foi suspenso, removido, trocou de e-mail ou desconectou o aparelho nesse meio-tempo não entra. A resposta é a de sempre, a de um pedido que acabou, e não conta que alguém acabou de entrar.
- **Um código errado nesses 10 segundos acaba com o pedido.** Sem isso, quem tivesse o segredo poderia tentar códigos sem limite até o prazo acabar.
- **O pedido fica no banco por esse tempo, sem o código** nem a mensagem que o levava, e sai na limpeza dos que venceram. Se o relógio do servidor for acertado, os 10 segundos valem para os dois lados.
- **Quando a primeira resposta chegou, mas a página ainda não trocou**, o navegador já tem a chave e já largou o pedido. O envio que vem sem pedido, de um navegador em que alguém já entrou, segue para o app, como na conta da empresa.
- **Depois dos 10 segundos, repetir não abre nada.** Quem segura Enter por mais de 10 segundos sem que nenhuma resposta chegue volta à página do e-mail, lê que o código ou o convite não vale mais, e entra com outro código.

Quem plantou um segredo no navegador de alguém e também leu o código que essa pessoa digitou poderia usá-los nesses 10 segundos. Já podia, até a pessoa enviar o código. A diferença é que os dois ficam com a mesma chave, e **Seus aparelhos** mostra um só: desconectá-lo tira os dois. Em `https`, outro site não consegue plantar esse cookie.

**O código de quem ainda vai aceitar um convite segue a mesma regra.** Ele não abre nada: prova o endereço e leva à página do nome, sob um segredo novo. O mesmo código, com o mesmo segredo e até 10 segundos depois, leva à mesma página.

- **O segredo novo sai do segredo do pedido e do código**, por HMAC com a chave do servidor, como as chaves. Quem só plantou o segredo do pedido não chega a ele: vê o passo do código, nunca o convite. Quem também leu o código poderia chegar, nesses 10 segundos, como na chave.
- **O pedido e a prova são duas linhas.** Um código errado, ou o fim dos 10 segundos, acaba com o pedido. A prova de quem acertou continua, com os 30 minutos que tem para dizer o nome, e não guarda nada do código.
- **Os 30 minutos contam da hora em que o código foi aceito**, pelo relógio de então. Se ele foi atrasado desde o pedido, a pessoa chega ao nome do mesmo jeito.

**A página recarregada antes da resposta mostra de novo o passo do código**, enquanto ele ainda pode ser repetido. O mesmo código leva a pessoa aonde a resposta perdida levaria, no mesmo aparelho. Só o segredo não basta: a página não entra sozinha, porque quem o plantou também poderia recarregar. Depois dos 10 segundos, ou recarregada depois que o nome foi aceito, ela volta ao e-mail. O aparelho da resposta perdida fica em **Seus aparelhos**, sem uso, até a pessoa desconectá-lo.

## Não dizer quem tem conta

Endereço conhecido, desconhecido, suspenso ou removido recebe a mesma resposta. O pedido também faz o mesmo trabalho no banco: grava um código e uma mensagem na fila em todos os casos. Só quem envia, depois e fora da resposta, decide se há a quem mandar. Um código certo de quem não pode entrar é lido como errado.

## A fila

A mensagem fica no PostgreSQL até sair, então sobrevive a um reinício. São até 5 envios, com esperas de 10, 30, 60 e 120 segundos, e nunca depois que o código venceu. A de um convite espera até um dia, para passar por uma noite com o servidor desligado.

Saem até 4 mensagens ao mesmo tempo, os códigos antes dos convites. Os convites ocupam no máximo 3 desses lugares, porque um código vale só 10 minutos: com um servidor de e-mail lento, muitos convites de uma vez não podem segurar a entrada de ninguém.

Para poder reenviar, a fila precisa do código, e não só do HMAC. Ele fica cifrado com a chave do servidor, e a linha sai do banco assim que a mensagem é entregue, desiste ou vence. A outra opção era sortear outro código a cada tentativa. Ela deixaria duas mensagens com códigos diferentes na caixa da pessoa quando o servidor de e-mail aceita a mensagem e cai antes de responder.

Quando o servidor de e-mail recusa ou não responde, fica sabendo quem está confirmando o próprio endereço, nas configurações, já dentro da conta. A tela diz que não deu para confirmar o envio, sem o motivo técnico, e volta ao normal se uma nova tentativa der certo. Ela não afirma que o código não saiu: o servidor de e-mail pode ter aceitado a mensagem e caído antes de responder, e o código que chegar vale até vencer ou até outro ser pedido. A página de entrada não diz nada: contar que o envio falhou contaria que o endereço tem conta. No convite, a lista diz o mesmo a quem pode convidar, que já vê o endereço.

## Os limites

| Quem pede | Limite |
| --- | --- |
| Um estranho, por e-mail e rede | 5 por hora, 10 por dia |
| Um estranho, por rede | 40 em 15 minutos |
| Todos os estranhos, por e-mail | 30 por hora, 60 por dia |
| Um navegador que já entrou com aquele e-mail | 10 em 15 minutos, à parte dos estranhos |
| Todos esses navegadores, por e-mail | 40 por dia, e depois contam como estranhos |
| Quem confirma o próprio e-mail | 5 por hora, 15 por dia |
| Convites por e-mail, por endereço | 3 por hora, 6 por dia |
| Convites por e-mail, por quem convida | 30 por hora, 100 por dia |
| Códigos de entrada e convites que saem pelo servidor de e-mail | 3000 por hora |

O navegador que já entrou guarda uma prova disso, que não abre nada e só o conta à parte. É um segredo que sai, por HMAC com a chave do servidor, da chave daquele aparelho, e o banco guarda o hash. Quem envia o mesmo código duas vezes recebe a mesma. A prova deixa de valer quando a pessoa é suspensa ou removida, quando ela desconecta aquele aparelho a partir de outro, quando o mesmo navegador entra de novo e recebe outra, e depois de um ano. Se o próprio navegador se desconecta, a prova fica: é ele quem vai pedir o próximo código, e sair não é motivo de desconfiança.

Passado o limite de convites por e-mail, o convite é criado do mesmo jeito, e a tela pede a quem convidou que mande o link.

O teto geral conta só a mensagem que vai mesmo sair, na hora de entregá-la ao servidor de e-mail. Se contasse pedidos, poucas redes com endereços inventados travariam a entrada de todos. Passado o teto, a mensagem não sai, o log diz isso sem o endereço, e quem pediu lê a mesma resposta de sempre. Uma rede é um endereço IPv4 ou um bloco IPv6 de 48 bits. As contagens ficam no banco sob um HMAC.

Um estranho consegue no máximo 60 códigos por dia de um e-mail. Com 5 tentativas em cada um, são 300 palpites em um milhão de códigos: 0,03% de chance por dia. Quem também tiver um navegador que já entrou com aquele e-mail soma outros 40 códigos: 100 códigos, 500 palpites, 0,05% por dia.

**O que ainda dá para fazer.** Quem pede de 6 ou mais redes consegue gastar o limite de um e-mail. Enquanto isso, essa pessoa não entra num aparelho novo com código. Os aparelhos dela continuam conectados, um navegador que ela já usou continua pedindo código, e um link sempre abre. Quem ficou com um navegador que já entrou com aquele e-mail pode gastar os 40 do dia. Os outros navegadores conhecidos passam então para os limites de estranho, e só param se esses também acabarem. O app de mesa não tem a prova do navegador conhecido: conta como estranho. Quem souber o endereço de muita gente da equipe também pode gastar a cota diária do servidor de e-mail, que costuma ser menor do que o teto daqui.

## O app de mesa

A primeira tela pede o e-mail. O endereço do servidor vem de `config/product.json`, do build ou de um arquivo na pasta de dados. Sem nenhum, o app pede o endereço e confere se quem responde é um PopOS.

Quem fala com o servidor é o processo principal. A página só desenha o que ele manda, e nunca vê a chave nem o segredo do pedido. O app confere que o computador sabe guardar a chave antes de pedir o código, para não gastar um à toa.

O convite aceito também é o que o app mostrou. O servidor escreve qual foi junto do segredo do pedido, no campo `flow`, que todo app devolve como veio. Por isso a regra vale para os apps já instalados, sem nada novo no banco:

- **O app desta versão** recebe o outro convite, mostra com o aviso e espera outro sim.
- **Um app mais antigo** não sabe mostrar o outro. Ele lê que o convite mudou e que é preciso pedir outro código, e esse código já traz o convite de agora. Repetir o sim não entra. Aceitar na segunda vez seria mais curto, mas o servidor não tem como saber se a primeira resposta chegou à pessoa. Esse app diz quem convidou, e não o papel. O convite aberto pelo link também diz o papel, no idioma que o app manda ao ler o convite; um app que não manda o idioma recebe só quem convidou. Um app desta versão num servidor anterior a ela também não mostra o papel, que só o servidor sabe dizer. Quem provou o endereço por qualquer app antes de o servidor ser atualizado também pede outro código ou dá outro sim, uma vez só.

O app nunca gasta um código que veio de fora sem mostrar o endereço numa caixa do sistema e receber um sim. Um convite aberto assim ainda pede o nome antes de ser usado.

## O que foi descartado

- **Link no e-mail em vez de código.** Leitores de e-mail e antivírus abrem links sozinhos, e o link abre no navegador do celular quando a pessoa está no computador. Um código também evita ensinar a clicar em links que pedem para entrar.
- **Endereço de e-mail escrito pelo administrador em contas existentes.** Vira tomada de conta.
- **Servidor de e-mail próprio ou a conta do Tucano.** O PopOS não manda nada por serviço de outros. `TUCANO_ACCOUNT` não é usada.
- **Limites em memória.** Um reinício os zeraria.
- **Guardar no banco qual convite foi mostrado.** Duas abas do mesmo navegador dividem o pedido, e a segunda mudaria o que a primeira mostrou. O que volta com o formulário é o daquela página.

## Consequências

- A migração 62 impede a volta a uma imagem anterior sem restaurar uma cópia.
- Quem controla a caixa de e-mail entra como a pessoa. É o preço de não ter senha, e vale também para o domínio inteiro da empresa.
- Quem controla o servidor SMTP lê os códigos. Por isso o TLS é obrigatório fora da própria máquina, e uma restauração não traz a configuração de SMTP da cópia: ela nomeia as variáveis para o administrador pôr de volta.
- Atrás de um proxy, o servidor precisa de `TUCANO_TRUST_PROXY=1`. Sem isso, todos contam como uma rede só. O `new-client` já configura.
- A migração 68 também impede a volta. Uma instalação que já tem SMTP e `TUCANO_URL` passa a mandar os convites por e-mail ao atualizar.
- Ficam para depois: remover o próprio e-mail sem pôr outro e os passos de primeiro acesso.
