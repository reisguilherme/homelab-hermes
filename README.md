# homelab-hermes (Spoke 2)

Assistente pessoal multi-spoke do **HomeServer** baseado em **Hermes Agent v1.0.4** (Web UI `:9119`, WhatsApp e API interna `:8642` consumida pelo `spoke-dashboard`), implantado no namespace `spoke-hermes` via **K3s + FluxCD + SOPS/Age**.

## Integrações MCP Configuradas

| Servidor MCP | Namespace Destino | Finalidade |
|---|---|---|
| `media` (`arr-mcp`) | `spoke-mediaserver` | Consultas, pedidos, downloads, legendas, fila qBit e gerenciamento de mídia com preview/confirmação. |
| `observability` (`prometheus-mcp`) | `platform-observability` | Consulta somente leitura de saúde dos nós, uso de disco/RAM e alertas ativos no Prometheus do Hub. |
| `ops` (`ops-mcp`) | `platform-observability` | Inventário e operações restritas dos Spokes com [prévia e confirmação explícita](profile/skills/homelab-ops/SKILL.md). A escrita GitOps requer credencial própria no servidor MCP. |

## Estrutura

- `profile/`: Identidade (`SOUL.md`), instruções de runtime do assistente (`AGENT_INSTRUCTIONS.md`), configuração única (`hermes.yaml`), skills (`skills/`) e plugin `advanced-delegation`.
- `docker/hermes-whatsapp/`: build de teste da ponte nativa. O Deployment usa a imagem oficial do Hermes fixada por digest.
- `kubernetes/`: Manifestos declarativos (`Namespace`, `ResourceQuota`, `PVC`, `ConfigMap` gerado, `Deployment`, `Service`, `Ingress`, `NetworkPolicy`).
- `secrets/`: Template `hermes-secrets.example.yaml` para criptografia SOPS/Age.

## Validação Local

```bash
node scripts/validate.mjs
python3 -IB scripts/test_prepare_hermes_state.py
```

## Acesso e operação

O Hub restringe o acesso à rede privada e termina o TLS. O Ingress aceita somente o Hub via `hub-only`. O Hermes Web autentica `root` com o provedor nativo em `:9119`. Para rotacionar a senha, atualize `ROOT_PASSWORD` no Secret `hermes-secrets` com SOPS/Age e entregue a revisão pelo Flux antes de alterar o template do pod para recarregar o ambiente.

O Deployment usa a estratégia `Recreate` e um único container de aplicação com limite de 1536 MiB. O PVC `hermes-data` mantém a sessão do WhatsApp. O gateway usa OpenAI para transcrever áudio. Ao atualizar a imagem, mantenha o mesmo digest no Deployment e no [teste da ponte](docker/hermes-whatsapp/README.md). Valide a sessão, a interface Web e a API do HomeShip após a reconciliação.

## Google AI Studio pelo painel privado

Na imagem 1.0.4, use a [interface compatível com OpenAI do Gemini](https://ai.google.dev/gemini-api/docs/openai). A integração usa o recurso de endpoints personalizados do próprio Hermes e dispensa a instalação de plugins.

1. Entre no [Hermes Web](https://hermes.greis.dev.br) como administrador e abra **Settings → Providers → Custom Endpoints**.
2. Use o nome `AI Studio`, a URL `https://generativelanguage.googleapis.com/v1beta/openai/` e o modo **Chat Completions**. Escolha um modelo Gemini disponível na conta que aceite ferramentas.
3. Insira a chave somente no campo de credenciais. Salve o endpoint, torne o modelo padrão e abra uma nova conversa. Teste uma consulta de leitura ao catálogo de mídia.
4. Depois de uma reinicialização, confira o modelo selecionado e repita a consulta. Para voltar ao provedor anterior, selecione-o como padrão.

O servidor grava o segredo do endpoint em `/opt/data/.env` no PVC. O init aplica permissão `0600` e preserva a referência à variável, as escolhas de modelo e a cadeia de fallback. As políticas de segurança, servidores MCP e ferramentas permitidas vêm sempre do Git. A credencial OpenAI gerenciada por SOPS permanece disponível para a transcrição e para uso como fallback. Evite duplicar a chave do painel em variáveis injetadas pelo Deployment.
