# WhatsApp no Hermes 1.0.4

A ponte oficial seleciona a versão do WhatsApp Web com Baileys e uma segunda consulta ao WhatsApp Web. Em caso de recusa 405, usa espera progressiva e preserva a sessão. A rede do pod permite a saída HTTPS direta.

O Dockerfile desta pasta testa a ponte sem modificar o JavaScript. Execute `docker build --network=none docker/hermes-whatsapp` na raiz do repositório. O Deployment usa o mesmo digest oficial do Hermes Agent. O áudio recebido pelo WhatsApp usa o provedor OpenAI definido no ConfigMap.
