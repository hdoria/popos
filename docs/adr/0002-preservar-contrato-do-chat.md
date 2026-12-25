# Preservar o contrato do chat durante a migração

O servidor web e o Electron usam o mesmo núcleo. Vamos manter Node.js e TypeScript no servidor e no motor de agentes, React na web e os contratos atuais de RPC e eventos. Isso permite comparar o efeito da [mudança de banco](0001-postgresql-por-instalacao.md) sem trocar ao mesmo tempo os clientes e os adaptadores dos agentes.

## Consequências

O acesso ao PostgreSQL exige operações assíncronas. A prova começa pelo fluxo que vai do convite à leitura de mensagens em canal fechado. Cada operação precisa concluir a transação antes de publicar eventos de sucesso.

Uma comparação entre Tauri e Electron fica para depois do piloto web. Para considerar Rust no servidor, primeiro medir um gargalo de CPU e comparar o módulo isolado sob a mesma carga.

No PostgreSQL há uma diferença proposital: quando alguém lê uma conversa, só as páginas dessa pessoa recebem o evento `conversation`. O núcleo antigo o enviava a todos os leitores, cada um com a própria contagem, que não tinha mudado.
