# Navegador dos agentes

**Decisão de 24/12/2026.** Um agente usa um navegador que a pessoa vê ao vivo, assume para fazer login e devolve. O agente para e pede aprovação sempre que o navegador fosse enviar ou mudar algo num site. A primeira versão funciona só na conversa direta com o agente.

O Chrome roda numa caixa própria do [executor](https://github.com/hdoria/popos/pull/295), separada das que rodam código. Quem chegasse aos arquivos dele leria os logins de todos os sites da sessão. O código está em `src/runner/browser/` e recebe dois canais de bytes ligados ao Chrome. Ele não sabe quem é a pessoa: o servidor decide quem pode cada coisa.

## O que já existe e o que falta

| Parte | Situação |
| --- | --- |
| Controle do Chrome, trava de envios e proteção da senha | Pronto neste módulo, provado num Chromium real |
| [Sessões, sites, quem pode usar e quem está no controle](../postgres-browser.md) | Pronto no banco, ainda sem tela |
| Ligação com a caixa, tela de ver, assumir e devolver | Espera o canal contínuo, o perfil guardado e a rede do executor |
| Ferramentas do agente, pedido de login e aprovação na conversa | Depois da ligação com a caixa |
| Downloads | Por último. Até lá o navegador recusa todos |

## Quem está no controle

O navegador é do agente ou de uma pessoa, nunca dos dois. Cada troca aumenta o número do **turno**. Um pedido de um turno que já passou é recusado, mesmo que esteja no meio. O turno também sobe sem troca de mãos, quando o agente começa outra resposta ou outra pessoa assume. O servidor é quem conta os turnos e diz em qual o navegador abre. O navegador só aceita número inteiro e maior que o anterior.

- **Ao assumir**, o que o agente fazia para na hora, mesmo numa página travada, e o que esperava aprovação é cancelado. Até a pessoa clicar, digitar ou rolar, a página onde o agente mexeu continua sem enviar nada. Muitas páginas tentam de novo quando um envio falha, e quem assume para impedir uma compra não pode causá-la.
- **Com a pessoa no controle**, o agente não lê nem age, e nada do que ela envia é retido.
- **Ao devolver**, a aba vai para uma página vazia, as outras fecham, o histórico é apagado e só então o endereço é aberto de novo. Se algo falhar no meio, o navegador fecha, para o agente não ler a página que a pessoa usou. Se só o endereço não abrir, a página fica vazia. Se a pessoa assumir de novo no meio, no turno logo depois, ele continua aberto e é dela, talvez já na página vazia. Quem acompanha deixa de ver a página no instante em que ela é devolvida. Uma aba travada não atende mais nada: outra entra no lugar dela, e o que o site guardou só naquela aba (_sessionStorage_) se perde.
- **Quando o agente começa outra resposta**, a anterior para e o que ela tinha retido é cancelado. A página fica onde estava.
- **Se quem estava com o navegador saiu sem devolver**, a próxima pessoa ou o agente recebe a página aberta de novo, como na devolução. Até lá ninguém a vê.
- **Se um turno foi pulado**, o navegador ficou livre no intervalo e quem chega pode ser outra pessoa. A página é aberta de novo antes, também quando quem estava com ela era o agente.

## Como o servidor reconhece um envio

**Pelo pedido de rede, nunca pelas palavras da página.** Um botão que compra pode dizer “Próxima página”. O Chrome entrega cada pedido antes de ele sair, também os de abas novas e de programas em segundo plano (_workers_).

| Pedido, com o agente no controle | O que acontece |
| --- | --- |
| Leitura (`GET`, `HEAD`, `OPTIONS`) | Passa |
| Abrir página fora da lista de sites | Recusado, e o agente fica sabendo |
| Qualquer outro método, para site da lista, depois que o agente mexeu na página | Espera a pessoa |
| O mesmo, antes de o agente mexer na página | Passa |
| Envio para site fora da lista, ou aviso que ninguém espera (_beacon_, `ping`) | Descartado |

**O que espera é o próprio pedido, parado dentro do Chrome.** Com o sim, o navegador solta aquele, uma vez só, sem clicar de novo. Se a página desistiu dele, mudou ou passaram 10 minutos, não há o que enviar, e o agente precisa refazer. Enquanto algo espera, o agente só lê.

**Às vezes não dá para saber se foi.** Se o Chrome recebeu a ordem de soltar o pedido e não confirmou, por travar ou fechar, a resposta separa esse caso (`unsure`) do que não foi enviado. O agente não pode repetir por conta própria: pede à pessoa que confira no site.

A pessoa vê o site, o método, os nomes dos campos e a tela. Os valores dos campos não saem do navegador.

No máximo dez esperam ao mesmo tempo. O que passar disso é descartado.

O que a página envia antes de o agente mexer nela é o que ela envia a qualquer visitante. Amazon e Booking, por exemplo, só abrem depois de uma verificação enviada por `POST`. Um _worker_ ou um quadro de outro site não diz de que página veio, e por isso o envio dele nesse momento é descartado.

Só páginas de site contam como novas: uma aba vazia aberta por um clique continua sendo obra desse clique. Uma janela que a página abriu e ainda alcança conta junto com ela, porque uma pode enviar pela outra. É assim que muitos pagamentos funcionam. Abrir um endereço novo fecha as outras abas do agente e apaga o histórico da que fica: a página anterior não volta com “voltar”.

Rolar a página não conta como mexer nela. Listas longas buscam mais itens por `POST` ao rolar, e uma página que quisesse abusar disso já poderia enviar ao abrir.

Quatro caminhos passariam por fora ou depois da trava, e por isso são fechados:

- **WebSocket.** O Chrome não o entrega. Toda página aberta para o agente recebe uma regra (CSP) que o proíbe, seja qual for o tipo ou o código da resposta.
- **Programa que o site deixa instalado (_service worker_).** Responderia no lugar do site e continuaria ali depois de a página fechar. A instalação é recusada para o agente e para a pessoa.
- **Página guardada pelo “voltar”.** Voltaria com o que estava para fazer. O navegador é iniciado sem essa memória.
- **Página ou pedido grande demais.** Uma resposta de 50 KB pode abrir em centenas de MB. Acima de 32 MB, somadas as páginas que estão abrindo, a página não abre, e um pedido desse tamanho não sai.

## A senha

A pessoa digita direto na página. O que ela digita não vai para registro nem banco.

Esconder só o campo de senha não basta. No protótipo, ela apareceu para o agente depois de “mostrar senha” e no título da página. Por isso são três proteções:

1. A página é aberta de novo ao devolver.
2. O que foi digitado num campo de senha fica só na memória do navegador e é trocado por `••••` em tudo o que o agente lê: texto, título, endereços, campos e os sites citados, também com outras maiúsculas, espaços e acentos ou com as letras escritas como num endereço (`%21`). Conta como campo de senha o que o site marca assim, o que esconde as letras e o que tem nome de senha, PIN, token, código de acesso ou código do cartão. O que a própria página escreve num desses campos, como uma senha sugerida, também é escondido, mesmo que ela o troque ou apague depois. A exceção é a cópia do que a pessoa está digitando: só conta inteira, porque cada começo esconderia palavras comuns. O navegador olha até 50 desses campos por vez e guarda os 100 valores mais recentes, para nenhuma página deixar as leituras lentas. Quando não dá para saber o que é o campo, como num login dentro de um quadro de outro site, conta como senha. Se o Chrome falha e não diz se uma tecla entrou, as duas possibilidades são escondidas. Depois de seis falhas assim, o navegador recusa o que é digitado até a pessoa clicar em outro lugar ou devolver.
3. O agente recebe texto, nunca a imagem.

## A imagem ao vivo

A tela pede uma imagem por vez e recebe a mais nova. Nada é gravado. Cada pedido permite conferir de novo o acesso de quem vê. O pedido diz o turno, e uma espera termina recusada assim que o navegador muda de mãos.

Medimos com atraso simulado de 80 ms e 8 Mbit/s: a imagem chegou com cerca de 0,1 s de idade. Numa resposta contínua, os quadros se acumularam no caminho e a idade passou de 1 s. Com 2 Mbit/s foram 0,3 s contra mais de 3 s.

## O que a ligação com o servidor precisa garantir

Este módulo não consegue garantir sozinho:

- **O processo do Chrome é de quem o iniciou, que também o encerra.** Isso vale quando `closed` se resolve, porque a linha com o Chrome pode acabar com ele ainda vivo, e quando `Browser.open` falha.
- **Nunca há dois Chromes no mesmo perfil.**
- O navegador recebe os turnos como o banco os contou, sem pular nem refazer a conta. É pelo turno pulado que ele sabe que ficou livre.
- Quando o navegador fica com ninguém ou os sites mudam, o Chrome daquela sessão fecha antes de a próxima pessoa começar. Quando o servidor liga ou o banco é restaurado, fecham todos. Um banco restaurado conta os turnos de um ponto anterior, e um navegador que ficasse aberto nunca pareceria atrasado.
- O acesso é conferido de novo na hora de soltar um envio aprovado, não só quando o agente o pediu.
- Um envio em `unsure` chega à pessoa como "não se sabe", nunca como "não foi".
- Só vê a imagem quem tem acesso à conversa e à sessão, conferido no pedido e outra vez antes de entregar cada imagem. Com uma pessoa no controle, só ela vê.
- O texto da página é conteúdo de fora. Depois de ler uma página, o agente não usa conhecimento, conectores nem memória naquela resposta, e nada do que leu vira memória.
- A lista de sites da sessão fica dentro dos destinos permitidos da instalação.
- A rede sai só pelo intermediário do executor, que recusa endereço interno e não leva UDP. É por UDP que sairia o WebTransport, outro caminho que o Chrome não entrega à trava.
- O perfil é credencial: fica fora do backup, e o Chrome fecha com calma antes de ele ser guardado. Depois de 12 sites ele tinha 104 MB, ou 20 MB compactado e sem os caches.
- A caixa do navegador mantém o isolamento do próprio Chrome (_sandbox_), com um perfil de seccomp só dela. Sem ele, uma página que explorasse uma falha do Chrome alcançaria a trava e os logins, que estão na mesma caixa.

## O que fica de risco

- **Site que muda algo com um simples link.** `GET` passa, então um site que compra ou apaga assim não é percebido.
- **Página que envia sozinha ao abrir.** Um link pode levar a uma página da lista que envia algo antes de o agente mexer nela.
- **WebRTC.** O Chrome 156 não tem regra que o proíba. O UDP é cortado na partida e na rede do executor, mas uma página da lista poderia abrir uma conexão TCP por ele. Um site mal-intencionado já consegue o mesmo com um `GET`. A regra que o cortaria (`Connection-Allowlist`) impede também redirecionamentos.
- **Envio repetido pelo Chrome.** Se o site derruba a conexão antes de responder, o próprio Chrome pode enviar de novo o mesmo pedido, como faz para qualquer pessoa. Ele não avisa a trava. Num teste, um sim virou três envios iguais. Evitar a cobrança dupla fica com o site.
- **Página que insiste.** Se ela ainda tenta reenviar depois que a pessoa que assumiu já clicou em algo, o envio sai como se fosse da pessoa.
- **Site que mostra a senha alterada**, por exemplo com uma letra em cada lugar, ou senha com menos de 4 caracteres, como o código de 3 dígitos do cartão.
- **Senha num campo que o navegador não lê**, dentro de um quadro de outro site ou de uma parte fechada da página (_closed shadow root_). Ele só esconde o que foi digitado em sequência. Escapa a senha corrigida no meio com um clique ou com Delete, a cortada pelo limite do campo (`maxlength`) e a que a própria página escreveu. Aceitável só num piloto acompanhado.
- **Senha escrita e enviada pela página no mesmo clique.** O campo não chega a ser lido com ela dentro.
- **Página que recria o próprio campo a cada letra, ou que não responde no meio.** Cada começo do que foi digitado, a partir de 4 letras, fica escondido, e some também de palavras comuns. O navegador não distingue isso de um código com um campo por dígito, em que cada parte precisa ser escondida.
- **Navegador que fecha no meio.** As senhas a esconder ficam só na memória. Depois de reiniciar, um site que ainda mostre uma delas a mostra ao agente. Guardá-las em disco seria pior.
- **Quem faz login empresta aquele acesso** a todos os que podem usar a sessão. A tela precisa dizer isso.
- **Perguntas da página** (`confirm`) são respondidas com não, também para a pessoa no controle.

## O que foi descartado

- **Reconhecer pelas palavras do botão**, como no app de mesa. Interrompe menos, mas a página escolhe as palavras.
- **Pedir aprovação em todo clique.** Cobriria os links que mudam algo, mas tornaria inviável uma tarefa de vários passos.
- **Recusar o envio e clicar de novo depois do sim.** A página pode ter mudado, e o segundo clique pode enviar outra coisa.
- **WebSocket para a imagem.** O servidor não atende WebSocket, e um pedido por imagem já dá a mais nova.
