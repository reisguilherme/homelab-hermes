import assert from "node:assert/strict";
import test from "node:test";
import {
  groupByDay,
  nextCursor,
  transcriptHref,
  safeMeetingLink,
  filterTasks,
} from "../src/models.ts";

test("agrega dias em ordem local mantendo reuniões mais novas no topo", () => {
  const older = { id: "a", started_at: "2025-01-10T12:00:00Z" };
  const newer = { id: "b", started_at: "2025-01-11T12:00:00Z" };
  assert.deepEqual(
    groupByDay([older, newer]).map((group) => group.items[0].id),
    ["b", "a"],
  );
});
test("reconexão mantém cursor monotônico por stream", () => {
  assert.equal(nextCursor(17, { id: 23 }), 23);
  for (const id of [17, 9, -2, "99", null])
    assert.equal(nextCursor(17, { id }), 17);
});
test("link de citação preserva o primeiro segmento e escapa identificadores", () => {
  assert.equal(
    transcriptHref("work-abc", "a&b", 0),
    "/?board=work-abc&meeting=a%26b&seq=0",
  );
});
test("busca de cards combina título ou descrição com o filtro de responsável", () => {
  const cards = [
    { title: "Ação", body: "Entrega interna", assignee: "human" },
    { title: "Entrega", assignee: "ops" },
  ];
  assert.deepEqual(filterTasks(cards, "entrega", "human"), [cards[0]]);
});

test("Markdown de reunião só cria links internos para o board e segmento declarados", () => {
  assert.equal(
    safeMeetingLink("/?board=work-acme&meeting=m-22&seq=0"),
    "/?board=work-acme&meeting=m-22&seq=0",
  );
  for (const candidate of [
    "//example.com/?board=a&meeting=b",
    "/api/secrets",
    "/?meeting=m&board=b&seq=-1",
    "javascript:alert(1)",
  ]) {
    assert.equal(safeMeetingLink(candidate), null);
  }
});
