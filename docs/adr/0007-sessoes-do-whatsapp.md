# Sessões do WhatsApp no servidor

**Decisão de 21/12/2026.** O vínculo de um número pertence à [instalação](0001-postgresql-por-instalacao.md). O servidor controla o processo que fala com o celular. O aplicativo de desktop e o navegador só usam as operações do servidor. Nenhum dos dois recebe credenciais do banco.

Cada vínculo tem um UUID, um login e um esquema próprios no PostgreSQL da instalação. O operador cria o login e registra a identidade da instalação e do vínculo. O processo lê essa identidade, confere as permissões e mantém uma trava na mesma conexão enquanto estiver ativo. Se perder a conexão, ele termina. Cada esquema admite um único aparelho. O servidor precisa conferir o número do aparelho antes de retomar a sessão.

As chaves do aparelho e os contatos mantidos pelo protocolo ficam separados das tabelas de aplicação. O conector cuida das tabelas do protocolo. O [núcleo único](0005-nucleo-unico.md) decide quem pode administrar o vínculo, receber o código de pareamento e guardar mensagens.

A cópia de teste exclui os esquemas de sessão. Quem restaura uma instalação precisa vincular de novo o aparelho. Isso evita que uma cópia antiga volte a usar chaves que o celular já revogou. Não importamos sessões de arquivos locais. O [procedimento de operação](../postgres-whatsapp.md) descreve as permissões e os testes sem telefone.
