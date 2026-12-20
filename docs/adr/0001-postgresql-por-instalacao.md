# PostgreSQL por instalação

**Decisão de 19/12/2026.** A instalação é a unidade de isolamento do [piloto empresarial](../plans/enterprise-pilot.md). Seguimos o padrão do agentes.chat com um PostgreSQL por instalação. Cada instalação tem servidor, banco, credenciais, volumes, registro de revogações e cópias próprios. Só o servidor e as ferramentas de operação acessam o banco pela rede interna.

Uma VPS pode hospedar várias instalações, cada uma com limites de CPU e memória. Isso permite atualizar e restaurar cada empresa separadamente. Uma falha na VPS ainda pode afetar todas elas. Antes de compartilhar a máquina, medir o uso simultâneo e confirmar os limites sob carga.

## Consequências

A prova de 5 dias usa o SQLite como referência para comparar o comportamento do chat. O servidor configurado para PostgreSQL deve falhar se o banco estiver indisponível. Gravar automaticamente no SQLite nesse caso criaria históricos divergentes.

Antes de ampliar a migração, verificar o isolamento de 2 instalações, a aceitação concorrente de convites e a leitura de canais com as mesmas permissões. Conferir a restauração em ambiente limpo e medir a abertura do chat com 100 e 1.000 conversas.
