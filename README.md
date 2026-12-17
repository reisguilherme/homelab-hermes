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

O [Dashboard do Hermes](https://hermes.greis.dev.br) em `:9119` usa o menu lateral **Keys**, **Models** e **Config**. Os nomes em português são **Chaves**, **Modelos** e **Configuração**. O formulário **Custom Endpoints** pertence ao cliente Desktop e está ausente do Dashboard 1.0.4.

### Cadastrar ou substituir a chave

1. No perfil principal, abra [**Chaves**](https://hermes.greis.dev.br/env). Se aparecer **Mostrar avançadas**, clique uma vez. Se aparecer **Ocultar avançadas**, os campos já estão visíveis.
2. Em **Fornecedores LLM**, clique na linha **Gemini** para expandi-la. O link **Obter chave** leva ao Google.
3. Na linha `GOOGLE_API_KEY`, clique em **Definir** ou **Substituir**, cole a chave do AI Studio e clique em **Guardar**. O campo exibe o texto enquanto você digita. Evite compartilhar a tela nesse momento.

Em inglês, siga **Keys → LLM Providers → Gemini → GOOGLE_API_KEY**. Use **Show Advanced** se necessário, depois **Set** ou **Replace** e finalize em **Save**.

O painel também lista `GEMINI_API_KEY` e `GEMINI_BASE_URL`. Mantenha a chave em uma única variável. Se apenas `GEMINI_API_KEY` estiver preenchida quando o pod iniciar, o init usará esse alias. Se ambas estiverem preenchidas, `GOOGLE_API_KEY` tem prioridade. Para rotacionar a chave sem trocar de variável, use **Substituir** na mesma linha. Deixe `GEMINI_BASE_URL` inalterada. Para variáveis fora do catálogo, **Chaves personalizadas → Adicionar uma chave personalizada** (**Custom Keys → Add a custom key**) adiciona uma variável de ambiente, sem registrar um provedor.

### Escolher o modelo padrão

1. Abra [**Modelos**](https://hermes.greis.dev.br/models) e localize **Model Settings → Main model → Change**. Esses rótulos estão em inglês no código do Dashboard.
2. Em **Set Main Model**, clique em **Refresh Models** para consultar o catálogo. Selecione **Google AI Studio** (`ai-studio`) e um modelo Gemini com suporte a ferramentas disponível na sua conta. Para localizar `models/gemini-flash-latest`, digite `gemini-flash-latest` em **Filter providers and models…**.
3. Clique em **Switch** e confirme **Switch model? → Reload**. A página recarrega. A nova conversa usa a seleção salva. A conversa anterior continua em **Sessions**. Para voltar, repita o procedimento com **OpenAI API**.

O cadastro da chave e a mudança de modelo são operações separadas. Se a lista estiver vazia, confira o perfil principal e a variável exata em **Chaves** e repita **Refresh Models**. A presença do provedor na lista por si só não confirma a validade da chave.

### Integração e persistência

O [ConfigMap](kubernetes/configmap.yaml) declara o provedor nomeado `ai-studio` com `key_env: GOOGLE_API_KEY`, `chat_completions` e a [interface compatível do Google](https://ai.google.dev/gemini-api/docs/openai) em `https://generativelanguage.googleapis.com/v1beta/openai`. O plugin nativo `model-providers/google` está ausente na imagem em produção e instalações automáticas ficam desativadas. A rota nativa `/v1beta` exige outro transporte. Nunca cole a chave em **Config → YAML**.

O Dashboard usa `GET` e `PUT /api/env` para as variáveis, `GET /api/model/options?include_unconfigured=1` para o catálogo (`refresh=1` ao clicar em **Refresh Models**) e `POST /api/model/set` para a escolha global. A API `/api/providers/custom-endpoints` existe no servidor, mas o frontend deste Dashboard não a chama. **Config → YAML** abre o editor de configuração geral.

O painel grava a chave em `/opt/data/.env` no PVC com modo `0600`. O [init](kubernetes/deployment.yaml) preserva a escolha de modelo e o fallback. A cada inicialização, ele reaplica a URL e a referência de chave do AI Studio, as políticas e os servidores MCP definidos no Git. A chave OpenAI do SOPS continua disponível para transcrição.
