# homelab-hermes (Spoke 2)

Assistente pessoal multi-spoke do **HomeServer** baseado em **Hermes Agent v0.23.3** (modelo primário `gpt-6.2-sol`, Web UI `:9119`, WhatsApp e API interna `:8642` consumida pelo `spoke-dashboard`), implantado no namespace `spoke-hermes` via **K3s + FluxCD + SOPS/Age**.

## Integrações MCP Configuradas

| Servidor MCP | Namespace Destino | Finalidade |
|---|---|---|
| `media` (`arr-mcp`) | `spoke-mediaserver` | Consultas, pedidos, downloads, legendas, fila qBit e gerenciamento de mídia com preview/confirmação. |
| `observability` (`prometheus-mcp`) | `platform-observability` | Consulta somente leitura de saúde dos nós, uso de disco/RAM e alertas ativos no Prometheus do Hub. |

## Estrutura

- `profile/`: Identidade (`SOUL.md`), instruções de runtime do assistente (`AGENT_INSTRUCTIONS.md`), configuração única (`hermes.yaml`), skills (`skills/`) e plugin `advanced-delegation`.
- `docker/hermes-whatsapp/`: Imagem opcional construída sobre `nousresearch/hermes-agent:v0.23.3` aplicando o fix reproduzível de versão do WhatsApp Web (`patch_whatsapp_bridge.py`).
- `kubernetes/`: Manifestos declarativos (`Namespace`, `ResourceQuota`, `PVC`, `ConfigMap` gerado, `Deployment`, `Service`, `Ingress`, `NetworkPolicy`).
- `secrets/`: Template `hermes-secrets.example.yaml` para criptografia SOPS/Age.

## Validação Local

```bash
node scripts/validate.mjs
```

## Reuniões e Kanban privado

A extensão [Reuniões Hermes](clients/meet-extension/) captura a aba do Meet e o microfone autorizado. A fila local mantém cada lote até receber a confirmação da gravação no SQLite. O Parakeet transcreve no pod e também atende o WhatsApp. O extrator envia janelas **de texto** à Responses API com `store: false`. O widget cria cards em `triage` atribuídos a `human` após o aceite. Administradores acessam o quadro e `/widget` em `https://kanban.greis.dev.br` pela LAN ou Tailscale, com sessão Authelia.

### Publicação e ativação

O Flux acompanha os fontes na `main`. Antes da primeira release, o proprietário provisiona os pacotes privados `hermes-agent` e `hermes-kanban-ui` em sua conta no GHCR com um marcador vazio. A publicação consulta a visibilidade e o ID de ambos na API autenticada do proprietário e verifica que o registry recusa acesso anônimo. As imagens permanecem no runner até o push.

1. Entregue a mudança das rotas do Hub via Ansible antes do corte. Do cliente privado, uma requisição anônima a `https://kanban.greis.dev.br/` deve redirecionar ao Authelia, inclusive quando ainda não há backend ativo. O host usado pelos pedidos do Seerr continua independente.
2. Disponibilize uma credencial do proprietário com escopo `write:packages` no secret de Actions `GHCR_PUBLISH_TOKEN`. O `GITHUB_TOKEN` da CI tem apenas leitura de conteúdo. Execute **Private meetings images** na `main` com `publish` ativado. O workflow testa as imagens e escreve os dois nomes completos com digest no resumo. A credencial de pull do cluster é separada.
3. Provisione `hermes-ghcr` em `spoke-hermes` com uma credencial de **leitura** dos dois pacotes. A partir de um arquivo Docker existente, restrito, com apenas a entrada `auths.ghcr.io` para essa credencial, o pipeline abaixo produz o manifesto cifrado. Inclua `hermes-ghcr.sops.yaml` em `secrets/kustomization.yaml` e entregue a mudança via Flux. O arquivo de origem deve permanecer fora do Git. A chave HMAC já possui manifesto SOPS próprio.

   ```bash
   set -euo pipefail
   kubectl create secret generic hermes-ghcr -n spoke-hermes --type=kubernetes.io/dockerconfigjson \
     --from-file=".dockerconfigjson=$REGISTRY_CONFIG" --dry-run=client -o json |
     sops encrypt --filename-override secrets/hermes-ghcr.sops.yaml --input-type json --output-type yaml \
       --output secrets/hermes-ghcr.sops.yaml
   ```

4. Execute `node scripts/promote-meetings.mjs --preflight "$RUNTIME_IMAGE" "$UI_IMAGE"` com os nomes completos e publique a revisão no fluxo GitOps. O Job verifica o pull privado, prepara os pesos no PVC e pode ser acompanhado no namespace. Com o contexto Kubernetes do homelab, execute `node scripts/promote-meetings.mjs "$RUNTIME_IMAGE" "$UI_IMAGE"` e revise o diff da segunda revisão. A ativação exige a conclusão do Job para aqueles digests. Para rollback, reverta a revisão de ativação pelo Git, preservando o PVC. Os limites somados do pod são 3776 MiB no namespace com quota de 4 GiB.
5. No Chrome ou Edge, carregue `clients/meet-extension` como extensão local. Configure o segredo de ingestão no popup a partir do seu cofre e autorize o microfone. Para replay de um arquivo, use a CLI com Node e ffmpeg no PATH. Em caso de interrupção, repita o comando com o mesmo `--meeting-id` e `--started-at` informados na primeira execução.

   ```bash
   export HERMES_WEBHOOK_MEETING_SECRET="$(sops decrypt --extract '["stringData"]["HERMES_WEBHOOK_MEETING_SECRET"]' secrets/hermes-meeting-ingest.sops.yaml)"
   node clients/meeting-ingest-cli/ingest.mjs --board personal --title "Piloto" reuniao.ogg
   unset HERMES_WEBHOOK_MEETING_SECRET
   ```

6. No piloto, valide a ingestão por 30 minutos, a reconexão do navegador, a busca por uma fala, o aceite único e a sessão WhatsApp. Meça memória e latência na VM 200. A retirada do Overseer e do Kaneo depende do piloto e da restauração verificada dos dados existentes, inclusive do SQLite local com WAL e dos volumes do PostgreSQL.

Os testes das imagens rodam em uma rede Docker isolada. Para repetir a verificação de integração:

```bash
docker build -t hermes-meetings:local .
docker build -f docker/kanban-ui/Dockerfile -t kanban-meetings:local .
node scripts/smoke-meetings.mjs hermes-meetings:local kanban-meetings:local
```
