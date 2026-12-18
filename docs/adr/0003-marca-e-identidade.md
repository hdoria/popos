# Separar a marca da identidade da instalação

O mesmo aplicativo atende empresas com marcas diferentes e o nome do produto ainda é provisório. O nome e o ícone padrão virão de um único manifesto do produto. Cada servidor poderá substituir os campos de marca permitidos para sua empresa.

## Consequências

Antes da primeira distribuição, definir identificadores próprios do aplicativo, diretórios de dados e serviço de credenciais. Esses valores devem permanecer estáveis quando mudar o nome exibido ou o nome do repositório. Ao trocar de empresa, descartar a marca anterior antes de aplicar a próxima.

Para testar a renomeação, mudar apenas o nome no manifesto e gerar outra versão. A atualização deve reabrir o mesmo espaço com a sessão e os dispositivos pareados e preservar a marca de cada empresa.

Em um teste separado, restaurar um backup PostgreSQL feito antes da troca de nome. Invalidar as sessões recuperadas e conferir o acesso com novas sessões.
