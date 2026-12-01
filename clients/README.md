# Coletores de reuniões

## Chrome ou Edge

Em `chrome://extensions` ou `edge://extensions`, habilite o modo do desenvolvedor e carregue a pasta `meet-extension` como extensão sem compactação. Use Chromium 116 ou posterior.

1. Abra a reunião no Google Meet e clique em **Reuniões Hermes**. Selecione o domínio e o board. Para trabalho, use `work-<cliente>`.
2. Cole a chave de ingestão no campo **Chave do webhook** e salve. A extensão restringe o acesso à chave aos próprios contextos confiáveis e a guarda no perfil local do navegador.
3. Clique em **Iniciar**. Na primeira utilização, conceda acesso ao microfone na página que a extensão abrir, volte ao Meet e clique em **Iniciar** novamente.
4. O indicador **REC** acompanha a gravação. O áudio do microfone entra no lote quando o controle de microfone do Meet indica que ele está ligado. Se a extensão perder o estado do controle, ela silencia o microfone local. O som da aba continua chegando aos alto-falantes.
5. Use **Abrir widget** para abrir a triagem. Ao terminar, clique em **Encerrar**. O popup mostra a quantidade de eventos pendentes. A fila no IndexedDB sobrevive a reinícios e remove cada lote após a confirmação de gravação do servidor. Se mudar a chave no servidor, salve a nova chave para retomar a entrega.

## Arquivo de áudio

Requer Node 22 ou posterior, FFmpeg no PATH e `HERMES_WEBHOOK_MEETING_SECRET` no ambiente do processo. A partir de `homelab-hermes`, execute, por exemplo, no PowerShell:

```powershell
node clients/meeting-ingest-cli/ingest.mjs --domain personal --board personal --title "Revisão semanal" reuniao.ogg
```

O CLI imprime o ID e o horário de início. Para retomar após uma interrupção, use o mesmo arquivo, título, domínio, board e versão do FFmpeg, com `--meeting-id` e `--started-at` iguais aos valores impressos. Os lotes já confirmados recebem o mesmo recibo. Para um teste local, `HERMES_MEETING_LOCAL_PORT` escolhe a porta do webhook em `127.0.0.1`. Em produção, o destino é `https://hermes.greis.dev.br/webhooks/meeting-chunk`.
