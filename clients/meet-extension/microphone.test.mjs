import {test} from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {readFile} from "node:fs/promises";

test("controle de microfone do Meet em português/inglês e sem estado reconhecido", async () => {
  const source = await readFile(new URL("./meet.js", import.meta.url), "utf8");
  let listener, buttons = [];
  vm.runInNewContext(source, {
    chrome: {runtime:{id:"fixture", onMessage:{addListener: fn => {listener = fn;}}}},
    MutationObserver: class {},
    document: {querySelectorAll: () => buttons},
  });
  function observe(label, flag) {
    buttons = label ? [{ariaLabel:label, hasAttribute:() => flag !== undefined,
      getAttribute:key => key === "aria-label" ? label : flag ?? null}] : [];
    let result;
    listener({op:"mic-status"}, {id:"fixture"}, value => {result = value;});
    return result;
  }
  assert.equal(observe("Ativar microfone"), "muted");
  assert.equal(observe("Turn off microphone"), "active");
  assert.equal(observe("Microfone", "false"), "active");
  assert.equal(observe("Microfone", "true"), "muted");
  assert.equal(observe("Ativar microfone", "unexpected"), "unknown");
  assert.equal(observe("Pesquisar"), "unknown");
  assert.equal(observe(), "unknown");
});

test("popup acompanha os três estados sem regravar os campos editados", async () => {
  const source = await readFile(new URL("./popup.mjs", import.meta.url), "utf8");
  let state = "active", poll;
  const fields = new Map();
  function field(id) {
    if (!fields.has(id)) fields.set(id, {textContent:"", addEventListener() {}});
    return fields.get(id);
  }
  vm.runInNewContext(source, {
    chrome:{runtime:{sendMessage:async ({op}) => ({ok:true, data:op === "mic-status" ? state :
      {recording:true,configured:true,pending:0,board:"personal",domain:"personal"}})}},
    document:{getElementById:field},
    setTimeout(fn) { poll = fn; },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(field("mic-status").textContent, "Microfone ativo");
  field("board").value = "edição em andamento";
  state = "muted"; await poll();
  assert.equal(field("mic-status").textContent, "Microfone mutado");
  state = "unknown"; await poll();
  assert.equal(field("mic-status").textContent, "Microfone não detectado");
  assert.equal(field("board").value, "edição em andamento");
});
