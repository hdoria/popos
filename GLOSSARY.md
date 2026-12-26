# Chat empresarial

Este vocabulário descreve o [piloto empresarial](docs/plans/enterprise-pilot.md). Uma pessoa pode participar de várias equipes da mesma empresa.

## Pessoas e acesso

**Empresa** é a organização que administra seu espaço de trabalho e decide quem tem acesso a ele.
_Evitar_ usar “equipe” para a empresa inteira.

**Instalação** é o ambiente de uma empresa, com identidade, histórico e permissões próprios.

**Equipe** é um grupo de pessoas que compartilha acesso a recursos da empresa.
_Evitar_ “setor”, que agrupa agentes.

**Gestor de equipe** é um membro que põe e tira pessoas de uma equipe específica. O dono e os administradores escolhem o que a equipe concede.
_Evitar_ “administrador”, que tem atribuições na empresa.

**Papel base** é a posição de uma pessoa na instalação. Cada pessoa tem um só papel base, de dono, administrador ou membro.

**Padrão dos membros** é o conjunto de permissões que todo membro recebe na instalação.

**Papel personalizado** é um conjunto de permissões que se soma ao padrão dos membros. Só membros recebem papéis personalizados e podem acumular vários.

**Concessão** é uma autorização para usar um recurso. Uma pessoa recebe a concessão diretamente ou por uma equipe.

**Acesso efetivo** é o conjunto de recursos que a pessoa pode usar agora, consideradas as concessões, a situação da conta e as restrições de cada conversa.

## Conversas

**Canal fechado** é um canal que exige participação explícita. Um papel base ou personalizado, por si só, não dá acesso ao conteúdo.

**Conversa privada entre 2 pessoas** é a conversa restrita a esse par.
_Evitar_ “DM” para esse caso. No Tucano, a DM é a conversa de uma pessoa com um agente.

**Limite de histórico** é o momento do primeiro convite na instalação. Nos canais a que tem acesso, só o dono vê as mensagens anteriores a esse limite.

**Reunião** é uma chamada de áudio ou vídeo vinculada a uma conversa. O acesso depende da participação atual nessa conversa.

**Chamada com um agente** é a reunião de uma pessoa com o agente da conversa privada dela, por voz. O que os dois dizem fica na conversa como mensagens.

## Navegador dos agentes

**Sessão do navegador** é um perfil do Chrome que pertence a um agente, com seus logins, sua lista de sites e a lista de quem pode usar.

**Assumir** é tirar o navegador do agente para usá-lo. **Devolver** é passá-lo de volta.

**Turno** é o período entre duas trocas de controle do navegador. Um pedido só vale no turno em que foi feito.
