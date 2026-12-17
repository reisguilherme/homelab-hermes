# homelab-hermes (Spoke 2)

Assistente pessoal multi-spoke do **HomeServer** baseado em **Hermes Agent v1.0.4** (modelo primário `gpt-6.2-sol`, Web UI `:9119`, WhatsApp e API interna `:8642` consumida pelo `spoke-dashboard`), implantado no namespace `spoke-hermes` via **K3s + FluxCD + SOPS/Age**.

## Integrações MCP Configuradas

| Servidor MCP | Namespace Destino | Finalidade |
|---|---|---|
| `media` (`arr-mcp`) | `spoke-mediaserver` | Consultas, pedidos, downloads, legendas, fila qBit e gerenciamento de mídia com preview/confirmação. |
| `observability` (`prometheus-mcp`) | `platform-observability` | Consulta somente leitura de saúde dos nós, uso de disco/RAM e alertas ativos no Prometheus do Hub. |

## Estrutura

- `profile/`: Identidade (`SOUL.md`), instruções de runtime do assistente (`AGENT_INSTRUCTIONS.md`), configuração única (`hermes.yaml`), skills (`skills/`) e plugin `advanced-delegation`.
- `docker/hermes-whatsapp/`: build de teste da ponte nativa. O runtime de produção inclui reuniões e Parakeet e é publicado no GHCR privado pelo workflow de imagens.
- `kubernetes/`: Manifestos declarativos (`Namespace`, `ResourceQuota`, `PVC`, `ConfigMap` gerado, `Deployment`, `Service`, `Ingress`, `NetworkPolicy`).
- `secrets/`: Template `hermes-secrets.example.yaml` para criptografia SOPS/Age.

## Validação Local

```bash
node scripts/validate.mjs
```

## Reuniões e Kanban privado

A extensão [Reuniões Hermes](clients/meet-extension/) captura a aba do Meet e o microfone autorizado. A fila local mantém cada lote até receber a confirmação da gravação no SQLite. O Parakeet transcreve no pod e também atende o WhatsApp. O extrator envia janelas **de texto** à Responses API com `store: false`. O widget cria cards em `triage` atribuídos a `human` após o aceite.

O Hub restringe o acesso à rede privada e termina o TLS. O Ingress aceita somente o Hub via `hub-only`. O Hermes Web autentica `root` com o provedor nativo de senha em `:9119`. O Nginx exige HTTP Basic de `root` para o quadro, `/widget`, arquivos estáticos, API e WebSockets de `https://kanban.greis.dev.br`. A credencial Basic e os cookies ficam no Nginx. A ingestão em `:8081` continua exclusiva para `POST /webhooks/meeting-chunk` com HMAC-V2.

Para rotacionar o acesso, atualize em conjunto `ROOT_USERNAME` (`root`), `ROOT_PASSWORD` e `KANBAN_HTPASSWD` no Secret `hermes-secrets` com SOPS/Age. O último campo contém uma linha htpasswd de `root` com SHA512-crypt, salt aleatório e 100.000 rodadas. Só esse campo é montado no Nginx. Entregue a revisão cifrada antes de ativar uma imagem que precise das novas chaves. Para o Hermes recarregar as variáveis, inclua na revisão GitOps uma alteração no template do pod. Valide o bloqueio anônimo em `/api/auth/me` do Hermes e `/` do Kanban nos respectivos listeners internos, seguido de acesso autenticado aos dois.

### Publicação e ativação

O Flux acompanha os fontes na `main`. Antes da primeira release, o proprietário provisiona os pacotes privados `hermes-agent` e `hermes-kanban-ui` em sua conta no GHCR com um marcador vazio. A publicação consulta a visibilidade e o ID de ambos na API autenticada do proprietário e verifica que o registry recusa acesso anônimo. As imagens permanecem no runner até o push.

1. Confirme o acesso privado à versão em produção. O comando `curl -I https://kanban.greis.dev.br/` deve retornar 401 e `WWW-Authenticate: Basic realm="Kanban"`, sem `Location`. A promoção verifica esse desafio sem enviar credenciais e sem seguir redirecionamentos.
2. Disponibilize uma credencial do proprietário com escopo `write:packages` no secret de Actions `GHCR_PUBLISH_TOKEN`. O `GITHUB_TOKEN` da CI tem apenas leitura de conteúdo. Execute **Private meetings images** na `main` com `publish` ativado. O workflow testa as duas imagens e escreve os digests publicados no resumo. Se mudar apenas a interface, selecione `ui_only` e use o digest ativo do runtime no preflight e na promoção. A credencial de pull do cluster é separada.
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

Os testes das imagens rodam em uma rede Docker isolada. O teste de integração usa o OpenSSL 3 local para criar uma credencial descartável.

```bash
docker build -t hermes-meetings:local .
docker build -f docker/kanban-ui/Dockerfile -t kanban-meetings:local .
node scripts/smoke-meetings.mjs hermes-meetings:local kanban-meetings:local
```
