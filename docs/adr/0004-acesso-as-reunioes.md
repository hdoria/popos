# Vincular o acesso à reunião ao acesso à conversa

No piloto, o servidor do chat vai decidir quem entra e permanece na reunião porque já concentra as regras de acesso à conversa. O serviço de voz em Python fará a integração com o LiveKit. O navegador enviará áudio e vídeo diretamente ao LiveKit.

## Consequências

Se a pessoa sair de uma equipe, recalcular o acesso efetivo e manter os acessos concedidos diretamente ou por outra equipe. Em canal fechado, a participação explícita continua obrigatória.

Se o acesso terminar, interromper a mídia e impedir nova entrada. No [LiveKit auto-hospedado](https://docs.livekit.io/frontends/reference/tokens-grants/#token-revocation), uma credencial emitida antes da remoção pode continuar válida. Por isso a sinalização precisa consultar a autorização em toda conexão e reconexão, mesmo com uma credencial dentro do prazo.
