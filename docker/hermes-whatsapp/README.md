# WhatsApp no Hermes 1.0.4

A ponte oficial seleciona a versão do WhatsApp Web com Baileys e uma segunda consulta ao WhatsApp Web. Em caso de recusa 405, usa espera progressiva e preserva a sessão. A rede do pod permite a saída HTTPS direta.

O Dockerfile desta pasta testa a ponte sem modificar o JavaScript. A imagem compartilhada com reuniões e Parakeet é construída pelo Dockerfile da raiz. A promoção valida o par de digests privados via Job e confirma que o Kanban exige autenticação HTTP Basic na rede privada.
