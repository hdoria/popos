# Usar PostgreSQL na VPS de cada empresa

O [piloto empresarial](../plans/enterprise-pilot.md) precisa permitir que a equipe restaure os dados de uma empresa sem afetar outra. Cada instalação terá seu próprio PostgreSQL na mesma VPS do servidor, com volume persistente e acesso pela rede interna. Isso permite atualizar e recuperar as instalações separadamente, com o custo de operar backups e migrações por empresa.

## Consequências

A prova de 5 dias usa o SQLite como referência para comparar o comportamento do chat. O servidor configurado para PostgreSQL deve falhar se o banco estiver indisponível. Gravar automaticamente no SQLite nesse caso criaria históricos divergentes.

Antes de ampliar a migração, verificar o isolamento de 2 instalações, a aceitação concorrente de convites e a leitura de canais com as mesmas permissões. Conferir a restauração em ambiente limpo e medir a abertura do chat com 100 e 1.000 conversas.
