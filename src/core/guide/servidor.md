# Tucano num servidor
> Conectar o navegador e o aplicativo de computador à mesma instalação PostgreSQL.

## O que precisa
O servidor precisa de um banco PostgreSQL próprio e de um diretório pra guardar suas chaves. Guarde o registro de revogações fora desse diretório. O navegador e o aplicativo usam o endereço do servidor. Só o servidor e as ferramentas de operação acessam o banco.

## Instalar
Use a versão deste repositório e siga `docs/server.md`. Pra testar pelo Docker Compose, configure `TUCANO_DATABASE_URL` e `TUCANO_INSTALLATION_ID` no arquivo privado `.env`. O banco já precisa estar acessível de dentro do contêiner. Execute `docker compose up -d --build`. Cada instalação precisa de volumes próprios. Para hospedar várias no mesmo servidor, use um banco, um contêiner e um subdomínio por instalação. O aplicativo guarda só a origem do endereço, sem o caminho.

## Acessar
Em uma instalação nova, crie o dono uma vez com `docker compose exec tucano node out/main/server.js owner Nome`. Guarde a chave de acesso em local seguro. Pra conectar um dispositivo, execute `docker compose exec tucano node out/main/server.js pair`. O código vale pra um único uso. Outras pessoas entram por convite.

## Manter rodando
Use um processo do servidor por instalação. Se perder a conexão, confira o servidor e o PostgreSQL. Preserve as chaves e o registro de revogações ao reiniciar.

## O que muda em relação ao app
A versão deste repositório precisa de conexão com o servidor até no computador. O histórico local anterior fica no disco. A instalação começa vazia e permite testar o chat com dados fictícios.
