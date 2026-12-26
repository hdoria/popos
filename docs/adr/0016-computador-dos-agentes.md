# Computador dos agentes

**Decisão de 24/12/2026.** Um agente roda código num ambiente isolado, mantido por um programa à parte, o **executor** (_runner_). O servidor do PopOS nunca roda código de agente nem recebe o socket do Docker. O executor roda na mesma máquina do servidor, com teto de recursos e prioridade menor. A empresa pode pôr outros em outras máquinas.

Como instalar e conferir está em [Computador dos agentes](../agent-computers.md).

## Um elo e as caixas

O executor tem dois tipos de contêiner:

- O **elo** (_link_) é o único que tem rede e que fala com o servidor. Ele nunca roda código de agente.
- A **caixa** (_box_) roda o código e não tem rede nenhuma: só a interface `lo`, sem rota para lugar algum. Não é uma regra de firewall que alguém possa esquecer de aplicar.

Os dois dividem só uma pasta em memória de 64 KB, com um socket. **O elo sempre chama, e a caixa só responde.** Quem dominar a caixa não consegue pedir nada a ninguém. O que ela responde tem tamanho e prazo limitados, e o elo confere o formato antes de usar.

O tipo da caixa vem da pasta em que ela foi montada, nunca do que ela diz de si. O navegador dos agentes terá um tipo próprio, separado do que roda código.

## O que ninguém recebe

**Ninguém recebe o socket do Docker, nem o elo.** Quem fala com esse socket manda na máquina inteira. Por isso o executor não cria contêineres: as caixas são serviços fixos do Compose, e a quantidade delas é o limite de ambientes ao mesmo tempo.

Uma caixa atende um ambiente e termina. O Docker a religa com as pastas vazias, porque elas ficam em memória. **Nada precisa ser apagado para o próximo ambiente começar limpo.**

O Docker demora cada vez mais, até um minuto, para religar um contêiner que termina antes de 10 segundos. Por isso uma caixa fechada antes disso mata tudo, recusa todo mundo e só então espera completar esse tempo.

**O ambiente dura enquanto a conexão de quem o abriu dura.** O elo a mantém aberta. Se ele cai, reinicia ou desiste de esperar a resposta, a conexão se fecha e a caixa termina, sem ficar ocupada até o prazo máximo.

## O elo e o servidor

**O elo pergunta e o servidor responde.** Ele faz um pedido HTTPS, que o servidor segura por até 25 segundos, e recebe o que há para fazer. Assim nenhuma porta se abre na máquina do executor, e ela pode ficar atrás de um roteador.

Cada executor tem uma chave própria, mostrada uma vez, da qual o servidor guarda só o resumo. O elo só a envia por HTTPS ou para um nome da rede interna, e não segue redirecionamento.

**A resposta diz o que deve estar aberto, e o elo encerra o resto.** Se um pedido para fechar se perde, a próxima resposta já não traz aquele ambiente. Quando um dos lados passa 60 segundos sem ouvir o outro, cada um encerra o que tinha. **Nada é refeito sozinho**, porque um comando repetido pode gravar duas vezes.

O estado fica na memória do servidor. Um reinício encerra os ambientes, que já não teriam quem os esperasse.

## Quem pode usar

Vem desligado. Para um agente usar o computador é preciso um executor conectado, a escolha daquele agente por um administrador e a permissão `use_computers` de quem pediu. Nenhum membro a tem de início.

O servidor confere tudo na mesma transação que entrega cada passo, e a cada 5 segundos enquanto o ambiente está aberto, também entre um passo e outro. Um "não" encerra o ambiente. O histórico diz quem usou qual computador e quando, nunca o que rodou.

## Numa resposta

O agente escreve um script, que roda sem ninguém aprovar. Pedir aprovação para cada script faria a pessoa aprovar sem ler, e numa caixa sem rede o script não alcança nada.

**Uma fonte por resposta**, como nos [serviços conectados](0011-conectores-remotos.md#texto-do-serviço-e-vazamento). A resposta que leu um serviço não roda código, e a que rodou não lê um serviço. Assim um texto lido de fora não escolhe o que roda, e o conteúdo de um arquivo não vai parar num serviço. Depois de um script, o agente também não propõe canal, tarefa, rotina, página do wiki nem documento. Ele ainda pode pedir uma mudança num serviço, e o cartão avisa quem aprova que pode ter rodado código antes. O aviso vale para toda a conversa em que uma resposta pediu para rodar código. Sem isso, bastaria o agente perguntar "Posso?" e pedir a mudança na mensagem seguinte. Marcar só quando a resposta leu a outra deixaria passar o que chega por um resumo ou por uma resposta no meio do caminho. O aviso continua no cartão depois da decisão e vai para o histórico da equipe, para quem reler o pedido.

**Os arquivos só vão se quem escreveu marcar a opção naquela mensagem.** Com computador, ela vale para qualquer tipo de arquivo. O servidor os lê de novo do banco quando o computador abre, com as mesmas conferências.

O computador abre no primeiro script e termina com a resposta. Rotina, nova tentativa e resposta que ninguém pediu não rodam código.

**Cada pessoa tem um computador aberto por vez.** Sem isso, duas respostas da mesma pessoa ocupariam as duas caixas da instalação padrão. Deixar sempre uma caixa livre para os outros daria no mesmo com duas caixas e, com mais, ainda deixaria uma pessoa ficar com quase todas. O agente que fica sem computador ouve só que ele está em uso, não que é o da mesma pessoa: num canal, a resposta contaria aos outros que ela tem outra conversa em andamento.

**O arquivo feito ali sai com a resposta, pelo mesmo caminho de qualquer anexo.** O agente diz quais no próprio pedido de rodar o script, sem uma ferramenta nova nem outra rodada. O servidor os busca na caixa, guarda em memória e só grava junto com a mensagem. Quem mandou os arquivos pode ter escrito neles algo que mude o script, então o servidor só aceita o que a página mostra ou um programa de escritório abre, e confere pelos bytes. Página da web, programa e arquivo compactado ficam de fora. O conteúdo não é limpo: uma planilha feita ali pode ter fórmulas.

O servidor não grava o script nem o que ele imprimiu. O que o agente copiar dali para a resposta, ou para os argumentos de um pedido a um serviço, fica guardado com eles.

## A rede

**Decisão de 25/12/2026.** A caixa continua sem rede. O ambiente que recebe uma saída ganha um endereço dentro da própria caixa, e o que o código manda para lá segue pelo socket até o elo. É o elo que abre a conexão, ou não. Quem dominar a caixa continua sem rota para lugar algum.

**Vale qualquer destino público.** A ideia de início era abrir só para destinos permitidos. Uma lista obrigatória faria cada empresa descobrir, site a site, de onde vem um pacote do Python ou um dado público. Quem quer a lista já a tem: a dos [destinos permitidos](../postgres-destinations.md), que vale para tudo o que sai por um agente. Com ela ligada, a caixa a obedece.

**O servidor decide em cada conexão**, na mesma transação que confere de novo a pessoa e o agente. Sem lista, só saem as portas 80 e 443. As outras são de outros programas, como banco e SSH, e só uma lista as nomeia.

**O elo recusa a rede de dentro, qualquer que seja a lista.** Ele é quem procura o nome, e o servidor pode estar noutra máquina, com outra rede. O nome é procurado uma vez, todos os endereços que ele dá têm de ser da internet, e a conexão vai para um deles. Procurar de novo na hora de conectar deixaria um nome que muda de endereço levar para dentro. Um redirecionamento é outra conexão e passa por tudo outra vez. O servidor também é recusado, pelo nome que o elo usa e pelo que as pessoas abrem: os dois nomes em si, e os endereços a que eles levam, tanto pela busca do sistema quanto pela dos sites, que podem responder diferente.

**Os outros endereços públicos da própria máquina, o elo não conhece.** A conexão até eles sai da rede privada do Docker, e pode passar por um firewall ou por um serviço que confia na rede local, o que alguém da internet não conseguiria. Por isso quem instala pode dizer quais são (`POPOS_REFUSED_ADDRESSES`), e o elo os recusa.

**O elo atende todas as caixas, então uma não pode derrubá-lo.** O código e os sites escrevem HTTP para o mesmo processo que tem a chave do executor. Por isso o elo lê só os cabeçalhos, com tamanho limitado, e copia o resto como veio. Um leitor de mensagens inteiras faz vários objetos para cada pedaço de um corpo, e quem escreve escolhe pedaços de um byte: em segundos o elo ficava sem memória. Cada conexão leva um pedido só, as perguntas ao servidor têm fila e ritmo, e os nomes dos sites não ocupam as threads do programa. A prova de contêiner faz esses ataques com a memória e o processador que o elo tem em uso.

**A saída vai para um processo à parte, sem a chave, antes de a rede ser ligada.** Os limites acima cobrem o que foi previsto. Uma falha nova ainda derrubaria os ambientes de todos, ou ficaria ao lado da chave ([#529](https://github.com/hdoria/popos/issues/529)).

**Uma pessoa aprova uma vez por resposta**, e a aprovação abre a internet toda até a resposta terminar. Aprovar site a site faria a pessoa aprovar sem ler, porque instalar um pacote passa por vários. Ligar por agente, sem perguntar, deixaria um arquivo mal-intencionado mandar para fora o que veio na mensagem sem ninguém ver. O pedido do agente e o cartão ainda não existem, e até lá nenhum ambiente recebe a saída.

**O que a aprovação não cobre.** Com rede, o script pode mandar para qualquer site o que está na caixa, e o elo não lê o que vai por HTTPS. Pela porta 443 passa qualquer protocolo, então alguém de fora pode manter um terminal aberto na caixa enquanto o script roda. A lista diminui isso, mas um site da lista pode hospedar coisas de outros.

## Dentro da caixa

O programa que segura a caixa é root, com três capacidades: trocar de usuário, trocar de grupo e encerrar processos. O código roda como outro usuário, sem nenhuma. O sistema de arquivos é só de leitura, menos `/work`, `/tmp`, `/dev/shm` e as filas de mensagem do kernel (`/dev/mqueue`), que terminam com a caixa. Valem os perfis padrão do Docker de seccomp e AppArmor.

Memória, CPU, processos e disco têm teto. O disco é memória, então o teto de memória cobre os dois. Se a memória acaba, o kernel encerra primeiro o código. Um código feito para isso ainda consegue que o programa que segura a caixa seja encerrado junto. O ambiente dele termina, e a caixa volta vazia. Um comando que passa do prazo morre com tudo o que ele abriu.

Ler e gravar arquivos da caixa acontece **como o usuário do código**. Um atalho que o código deixou apontando para outro lugar só chega aonde ele mesmo já chegava.

## Uma caixa aberta não é usada

A configuração pode ser mudada por engano. Por isso, antes de cada ambiente, uma sonda roda na caixa como o código rodaria e tenta sair. O elo julga o que ela achou. **Porta aberta, ou porta sobre a qual a sonda não disse nada, recusa a caixa.** Isso inclui qualquer pasta que não seja da própria caixa: um volume em `/work` levaria os arquivos de um ambiente para o outro.

Também recusa a caixa a máquina que manda as falhas de programa para outro programa, como fazem o Apport do Ubuntu e o systemd-coredump. O kernel roda esse programa como root, fora da caixa, com dados que o código escolhe.

Máquina sem AppArmor não recusa a caixa, porque muitas distribuições não o têm, mas a conferência avisa. Um perfil de seccomp trocado por outro mais fraco ela não percebe: só vê que existe um filtro.

A sonda pega erro de configuração, não uma falha nova do kernel.

## O que fica de risco

Um contêiner divide o kernel com a máquina. Uma falha do kernel que o seccomp do Docker não barre pode deixar o código sair. O que diminui o risco: nenhuma rede própria, nenhuma capacidade, nenhum namespace novo e o kernel em dia. Quem não aceita esse risco põe o executor numa máquina só dele.

Quem repete muito o ataque à memória faz o Docker demorar até um minuto para religar a caixa, porque ela morre sem esperar os 10 segundos. As caixas usam o mesmo usuário, então dividem alguns limites que o kernel conta por usuário, como os avisos de mudança em arquivo (inotify). As duas coisas atrasam ou atrapalham outros ambientes, mas não abrem nada.

A caixa também vê o que o kernel mostra a qualquer contêiner, como o modelo do processador e a memória total da máquina.

## O que foi descartado

- **Rodar o código no servidor, como outro usuário.** É o que o confinamento das [assinaturas](0012-assinaturas.md) faz com programas conhecidos. Código escrito por um modelo é outro caso, e ao lado estariam o banco e as chaves.
- **Criar um contêiner por ambiente.** Pede o socket do Docker.
- **Dar uma rede à caixa e barrar por firewall.** A regra pode faltar depois de um reinício, e o Docker escreve as suas por cima. Também não vê o nome do site, só o endereço.
- **gVisor ou máquina virtual.** Isolam melhor, mas pedem instalação na máquina ou virtualização, que muitas VPS não têm. Podem entrar depois sem mudar o protocolo.

## O que ainda falta

- Guardar a pasta de trabalho entre uma conversa e outra.
- O pedido de rede do agente e o cartão que o aprova. Até lá nenhum ambiente recebe a saída.
