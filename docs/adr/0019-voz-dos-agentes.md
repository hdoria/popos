# Falar com um agente

**Decisão de 25/12/2026.** Uma pessoa liga para um agente na conversa privada dos dois. Ela fala, e o agente responde em voz alta com o modelo e as instruções dele. O que os dois dizem vira mensagem da conversa. Nenhum áudio é guardado. Vem desligado: só funciona na instalação que configurar a voz dos agentes ([#502](https://github.com/hdoria/popos/issues/502)).

Agente em reunião de canal, ata, vários agentes na mesma chamada e gravação ficam para a [#190](https://github.com/hdoria/popos/issues/190).

## Dois programas

Ouvir e falar é trabalho do `agentes-voice`, o mesmo serviço que já controla o LiveKit ([0015](0015-porta-da-reuniao.md)). Ele é AGPL e continua separado: os dois conversam por HTTP, e nenhum código passa de um para o outro. O lado do PopOS foi escrito a partir do contrato publicado daquele serviço (`docs/protocol.md`).

| Quem | Faz |
| --- | --- |
| `agentes-voice` | Entra na sala como agente, manda a fala da pessoa para a Deepgram, percebe quando ela terminou ou interrompeu, e fala a resposta com a voz da ElevenLabs |
| PopOS | Decide quem pode ligar, chama o modelo do agente, guarda o que foi dito, faz o trabalho pedido e encerra a chamada |

As chaves da Deepgram e da ElevenLabs ficam só no `agentes-voice`. O PopOS não as conhece.

## O caminho de volta

O serviço de voz precisa perguntar coisas ao PopOS. Ele usa rotas próprias, em `/voice-bridge`, no mesmo endereço da página:

| Rota | Para quê |
| --- | --- |
| `GET /calls/<id>/context` | Nome e instruções do agente, quem está na chamada e as últimas mensagens da conversa |
| `POST /events` | O que foi dito, em texto |
| `POST /reply` | A resposta falada, em partes, enquanto o modelo escreve |
| `POST /handoff` | Um pedido que é trabalho de verdade |

Cada pedido traz uma credencial da instalação, comparada em tempo constante. Ela é outra, diferente da que o PopOS usa para mandar no serviço. Sem ela configurada, as rotas não existem.

A credencial sozinha não abre conversa nenhuma. A cada pedido de contexto, resposta ou trabalho, o banco confere de novo se a chamada está aberta, se a pessoa está nela e se ainda pode falar com aquele agente. As falas (`/events`) têm uma folga, porque a última chega depois que a pessoa sai: valem também enquanto a sala está sendo fechada, por no máximo um minuto depois do fim, só para as duas pontas daquela chamada e só se a pessoa ainda puder falar com o agente. O que chega é tratado como dado de fora: tem formato, tamanho e prazo.

## Conversa e trabalho

**A resposta falada é curta e não faz nada.** Ela usa o modelo do agente, as instruções dele e o texto recente daquela conversa. Não leva ferramenta, nota pessoal, memória, documento nem serviço conectado. Desligar ou interromper encerra a chamada ao modelo.

**O que exige trabalho vira um pedido comum.** Quando o agente percebe que precisa consultar ou fazer algo, a fala da pessoa entra na mesma fila de uma mensagem escrita. Valem os mesmos limites, ferramentas e cartões de aprovação. O resultado aparece na conversa, e o agente fala um resumo curto. Se faltar uma aprovação ou uma resposta, ele avisa que o cartão está na conversa.

Dizer "aprovado" em voz alta não aprova nada. Uma transcrição errada não pode autorizar uma ação. Pelo mesmo motivo, um endereço falado não abre página: o agente só abre os que a pessoa escreveu.

## O que fica guardado

- Cada fala terminada vira uma mensagem da conversa, marcada como falada. Ela fica pelo mesmo tempo das outras e é apagada pelas mesmas regras. O agente a lê depois como lê qualquer mensagem.
- Uma resposta interrompida fica só até a palavra que a pessoa ouviu.
- A mesma fala enviada duas vezes grava uma mensagem só.
- As mensagens ficam na ordem em que as falas chegam, que pode não ser a ordem em que começaram.
- O áudio passa pelo serviço de voz e pela Deepgram, e ninguém daqui o grava.
- **Deepgram.** Recebe a voz da pessoa e os nomes dela e do agente, para acertar os nomes. Os pedidos levam `mip_opt_out=true`. Com isso, ela diz guardar o áudio só enquanto processa. Sem isso, pode usá-lo para melhorar os modelos dela ([página da Deepgram](https://developers.deepgram.com/docs/the-deepgram-model-improvement-partnership-program)).
- **ElevenLabs.** Recebe o texto do que o agente fala. Isso inclui até 600 caracteres da resposta de um trabalho pronto, que pode ter vindo de documentos e de serviços conectados. A retenção zero existe só no plano para empresas ([página da ElevenLabs](https://elevenlabs.io/docs/developers/resources/zero-retention-mode)). Nos outros, o texto pode ficar guardado lá.

A tela diz, antes de a pessoa ligar, que a voz dela é transcrita por um serviço externo. Nenhuma instalação vem com a voz dos agentes ligada: sem valor em `TUCANO_VOICE_BRIDGE_TOKEN`, ela não existe. Quem administra a instalação decide se liga. O servidor aceita a chamada de qualquer cliente, então só ligue quando os aplicativos em uso já mostrarem o aviso.

## Quem pode ligar e quando acaba

Pode ligar quem pode escrever para aquele agente na conversa privada. A chamada acaba quando a pessoa sai, perde esse acesso ou é desconectada, e quando o agente é arquivado ou pausado. O corte é o mesmo das [reuniões](../postgres-calls.md): vale a partir do commit, e a sala é fechada em seguida.

## Quanto custa

Preços públicos em 25/12/2026, em dólar:

| Item | Preço |
| --- | --- |
| Deepgram Nova-3, ao vivo, um idioma | US$ 0,0048 por minuto na promoção, US$ 0,0077 sem ela |
| Reconhecer nomes próprios | US$ 0,0013 por minuto |
| ElevenLabs Flash | US$ 0,04 por mil caracteres falados |

Com o agente falando metade do tempo, a conta estimada é de US$ 0,02 a 0,03 por minuto, mais o modelo. É uma estimativa, não uma medição. As respostas faladas entram no relatório de uso e no limite mensal de IA. O gasto com a Deepgram e a ElevenLabs aparece só nas contas delas.

## Limites conhecidos

- Uma assinatura do Claude atende uma chamada por vez. Se o agente estiver fazendo um trabalho pela mesma assinatura, a resposta falada espera a vez.
- Se o serviço de voz cair no meio, a chamada continua aberta e o agente se cala. A tela avisa que ele não está na chamada.
- Se o PopOS não responder na hora em que uma fala termina, essa fala não é guardada: o serviço não tenta de novo.
- Um pedido de trabalho pode chegar antes da fala dele. Se essa fala nunca chegar, a próxima com as mesmas palavras é tomada por ela e não é guardada de novo.
- Se a pessoa cortar o aviso de um trabalho pronto nas duas primeiras palavras, essas palavras viram uma mensagem a mais.
- A última fala pode se perder se a pessoa desligar antes de a transcrição terminar.

## O que foi descartado

- **Usar as APIs de voz que ouvem e falam num modelo só.** O agente deixaria de usar o modelo escolhido para ele, e a assinatura não serviria.
- **Guardar a transcrição à parte.** Seria outro lugar para dar acesso, apagar e buscar. Como mensagem, ela segue as regras que já existem.
- **Dar ferramentas à resposta falada.** Uma consulta demora mais do que um silêncio aceitável, e haveria dois caminhos para aprovar a mesma ação.
- **Uma porta separada só para o serviço de voz.** Isolaria mais, mas pediria outra porta em cada instalação. A rota dos computadores dos agentes (`/runner`) já funciona assim, com credencial e no mesmo endereço.
