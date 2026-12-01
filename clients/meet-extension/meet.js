(() => {
  // Meet changes translated labels. An unknown microphone state closes the
  // local mic gate. The tab's remote participants remain audible.
  const micWords = /microfone|microphone/i;
  let watching = false, pending = false;
  function microphone() {
    const buttons = [...document.querySelectorAll("[aria-label][data-is-muted],button[aria-label],[role=button][aria-label]")];
    const mic = buttons.find(el => micWords.test(el.ariaLabel || "") &&
      (el.hasAttribute("data-is-muted") || /^(turn (on|off)|ativar|desativar|ligar|desligar)/i.test(el.ariaLabel)));
    if (!mic) return "unknown";
    const muted = mic.getAttribute("data-is-muted");
    if (muted === "false") return "active";
    if (muted === "true") return "muted";
    if (muted !== null) return "unknown";
    const label = mic.getAttribute("aria-label") || "";
    if (/^(turn off|desativar|desligar)/i.test(label)) return "active";
    if (/^(turn on|ativar|ligar)/i.test(label)) return "muted";
    return "unknown";
  }
  function info() {
    const tiles = [...document.querySelectorAll("[data-participant-id], [data-requested-participant-id]")];
    const name = tile => (tile.querySelector("[data-self-name], [data-participant-name]")?.textContent ||
      tile.getAttribute("data-participant-name") || tile.querySelector("[data-self-name]")?.getAttribute("data-self-name") || "").trim().slice(0, 100);
    const participants = [...new Set(tiles.map(name).filter(Boolean))].slice(0, 100);
    const speaker = tiles.find(tile => tile.matches('[data-is-speaking="true"],[data-speaking="true"]') ||
      tile.querySelector('[data-is-speaking="true"],[data-speaking="true"],[aria-label*="está falando" i],[aria-label*="is speaking" i]'));
    return {micState: microphone(), title: document.title.replace(/\s*[-–]\s*Google Meet$|^Meet\s*[-–]\s*/i, "").slice(0, 200),
      speaker: (speaker && name(speaker)) || "Participante", participants};
  }
  function update() {
    if (!watching || pending) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      const ended = [...document.querySelectorAll("button,[role=button]")].some(el =>
        /^(rejoin|voltar a participar|participar novamente)$/i.test(el.textContent.trim()));
      if (ended) {
        chrome.runtime.sendMessage({target: "background", op: "meeting-ended"}).catch(() => {});
        return;
      }
      chrome.runtime.sendMessage({target: "background", op: "metadata", info: info()}).catch(() => {});
    });
  }
  const observer = new MutationObserver(update);
  let heartbeat;
  function watch() {
    if (watching) return;
    watching = true;
    observer.observe(document.documentElement, {subtree: true, attributes: true,
      attributeFilter: ["data-is-muted", "data-is-speaking", "data-speaking", "aria-label"]});
    heartbeat = setInterval(update, 1000);
  }
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.op === "mic-status") reply(microphone());
    if (message.op === "meeting-info") { watch(); reply(info()); }
    if (message.op === "stop-watching") { watching = false; observer.disconnect(); clearInterval(heartbeat); }
  });
})();
