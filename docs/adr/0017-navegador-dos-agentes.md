# Navegador dos agentes

**Decisão de 24/12/2026.** Um agente usa um navegador que a pessoa vê ao vivo, assume para fazer login e devolve. O agente para e pede aprovação sempre que o navegador fosse enviar ou mudar algo num site. A primeira versão funciona só na conversa direta com o agente.

O Chrome roda numa caixa própria do [executor](https://github.com/hdoria/popos/pull/295), separada das que rodam código. Quem chegasse aos arquivos dele leria os logins de todos os sites da sessão. O código está em `src/runner/browser/` e recebe dois canais de bytes ligados ao Chrome. Ele não sabe quem é a pessoa: o servidor decide quem pode cada coisa.

## O que já existe e o que falta

| Parte | Situação |
| --- | --- |
| Controle do Chrome, trava de envios e proteção da senha | Pronto neste módulo, provado num Chromium real |
| Sessões, sites, quem pode usar e quem está no controle | Próximo PR, com as tabelas |
| Ligação com a caixa, tela de ver, assumir e devolver | Espera o canal contínuo, o perfil guardado e a rede do executor |
| Ferramentas do agente, pedido de login e aprovação na conversa | Depois da ligação com a caixa |
| Downloads | Por último. Até lá o navegador recusa todos |

## Quem está no controle

O navegador é do agente ou de uma pessoa, nunca dos dois. Cada troca aumenta o número do **turno**. Um pedido de um turno que já passou é recusado, mesmo que esteja no meio.

- **Ao assumir**, o que o agente fazia para, e o que esperava aprovação é cancelado.
- **Com a pessoa no controle**, o agente não lê nem age, e nada do que ela envia é retido.
- **Ao devolver**, as outras abas fecham, a página é aberta de novo no mesmo endereço e o histórico de navegação é apagado. Se algo falhar no meio, o navegador fecha, para o agente não ler a página que a pessoa usou.

## Como o servidor reconhece um envio

**Pelo pedido de rede, nunca pelas palavras da página.** Um botão que compra pode dizer “Próxima página”. O Chrome entrega cada pedido antes de ele sair, também os de abas novas e de programas em segundo plano (_workers_).

| Pedido, com o agente no controle | O que acontece |
| --- | --- |
| Leitura (`GET`, `HEAD`, `OPTIONS`) | Passa |
| Abrir página fora da lista de sites | Recusado, e o agente fica sabendo |
| Qualquer outro método, para site da lista, depois que o agente mexeu na página | Espera a pessoa |
| O mesmo, antes de o agente mexer na página | Passa |
| Envio para site fora da lista, ou aviso que ninguém espera (_beacon_, `ping`) | Descartado |

**O que espera é o próprio pedido, parado dentro do Chrome.** Com o sim, sai aquele, uma vez só, sem clicar de novo. Se a página desistiu dele, mudou ou passaram 10 minutos, não há o que enviar, e o agente precisa refazer. Enquanto algo espera, o agente só lê.

A pessoa vê o site, o método, os nomes dos campos e a tela. Os valores dos campos não saem do navegador.

O que a página envia antes de o agente mexer nela é o que ela envia a qualquer visitante. Amazon e Booking, por exemplo, só abrem depois de uma verificação enviada por `POST`. Só páginas de site contam como novas: uma aba vazia aberta por um clique continua sendo obra desse clique.

O Chrome não entrega o que passa por WebSocket e WebRTC. As páginas abertas para o agente recebem uma regra (CSP) que proíbe os dois.

## A senha

A pessoa digita direto na página. O que ela digita não vai para registro nem banco.

Esconder só o campo de senha não basta. No protótipo, ela apareceu para o agente depois de “mostrar senha” e no título da página. Por isso são três proteções:

1. A página é aberta de novo ao devolver.
2. O que foi digitado num campo de senha fica só na memória do navegador e é trocado por `••••` em tudo o que o agente lê: texto, título, endereço, campos. Quando não dá para saber o que é o campo, como num login dentro de um quadro de outro site, conta como senha.
3. O agente recebe texto, nunca a imagem.

## A imagem ao vivo

A tela pede uma imagem por vez e recebe a mais nova. Nada é gravado. Cada pedido permite conferir de novo o acesso de quem vê.

Medimos com atraso simulado de 80 ms e 8 Mbit/s: a imagem chegou com cerca de 0,1 s de idade. Numa resposta contínua, os quadros se acumularam no caminho e a idade passou de 1 s. Com 2 Mbit/s foram 0,3 s contra mais de 3 s.

## O que a ligação com o servidor precisa garantir

Este módulo não consegue garantir sozinho:

- Só vê a imagem quem tem acesso à conversa e à sessão, conferido a cada imagem. Com uma pessoa no controle, só ela vê.
- O texto da página é conteúdo de fora. Depois de ler uma página, o agente não usa conhecimento, conectores nem memória naquela resposta, e nada do que leu vira memória.
- A lista de sites da sessão fica dentro dos destinos permitidos da instalação.
- A rede sai só pelo intermediário do executor, que recusa endereço interno e não leva UDP. É por UDP que sairia o WebTransport, outro caminho que o Chrome não entrega à trava.
- O perfil é credencial: fica fora do backup, e o Chrome fecha com calma antes de ele ser guardado. Depois de 12 sites ele tinha 104 MB, ou 20 MB compactado e sem os caches.
- A caixa do navegador mantém o isolamento do próprio Chrome (_sandbox_), com um perfil de seccomp só dela. Sem ele, uma página que explorasse uma falha do Chrome alcançaria a trava e os logins, que estão na mesma caixa.

## O que fica de risco

- **Site que muda algo com um simples link.** `GET` passa, então um site que compra ou apaga assim não é percebido.
- **Página que envia sozinha ao abrir.** Um link pode levar a uma página da lista que envia algo antes de o agente mexer nela.
- **Site que mostra a senha alterada**, por exemplo com uma letra em cada lugar, ou senha com menos de 4 caracteres.
- **Quem faz login empresta aquele acesso** a todos os que podem usar a sessão. A tela precisa dizer isso.
- **Perguntas da página** (`confirm`) são respondidas com não, também para a pessoa no controle.

## O que foi descartado

- **Reconhecer pelas palavras do botão**, como no app de mesa. Interrompe menos, mas a página escolhe as palavras.
- **Pedir aprovação em todo clique.** Cobriria os links que mudam algo, mas tornaria inviável uma tarefa de vários passos.
- **Recusar o envio e clicar de novo depois do sim.** A página pode ter mudado, e o segundo clique pode enviar outra coisa.
- **WebSocket para a imagem.** O servidor não atende WebSocket, e um pedido por imagem já dá a mais nova.
