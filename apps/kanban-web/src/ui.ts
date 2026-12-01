import { safeMeetingLink } from "./models.ts";

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = "",
  className = "",
) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}
export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error("Elemento ausente: " + id);
  return node as T;
}
export function button(label: string, run: () => void, className = "") {
  const node = el("button", label, className);
  node.type = "button";
  node.addEventListener("click", run);
  return node;
}
export function link(label: string, href: string, newWindow = false) {
  const node = el("a", label);
  node.href = href;
  if (newWindow) {
    node.target = "_blank";
    node.rel = "noopener noreferrer";
  }
  return node;
}
export function select(
  label: string,
  items: { value: string; name: string }[],
  value: string,
) {
  const field = el("select");
  field.setAttribute("aria-label", label);
  for (const item of items) field.add(new Option(item.name, item.value));
  field.value = value;
  return field;
}
// Build a small Markdown subset from text nodes so transcripts and model output never become HTML.
export function markdown(text: string) {
  const fragment = document.createDocumentFragment();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const heading = /^#{1,6}\s+/.test(line);
    const list = /^[-*]\s+/.test(line);
    if (line.startsWith("> ")) {
      fragment.append(el("blockquote", line.slice(2)));
      continue;
    }
    const row = el(heading ? "h3" : "p");
    const internal = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(line.trim());
    const local = internal && safeMeetingLink(internal[2]);
    if (local && internal) {
      row.append(link(internal[1], local));
      fragment.append(row);
      continue;
    }
    if (list) row.append("• ");
    const value = heading
      ? line.replace(/^#{1,6}\s+/, "")
      : list
        ? line.slice(2)
        : line;
    for (const part of value.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g)) {
      if (part.startsWith("**") && part.endsWith("**"))
        row.append(el("strong", part.slice(2, -2)));
      else if (part.startsWith("`") && part.endsWith("`"))
        row.append(el("code", part.slice(1, -1)));
      else if (part.startsWith("*") && part.endsWith("*"))
        row.append(el("em", part.slice(1, -1)));
      else row.append(document.createTextNode(part));
    }
    fragment.append(row);
  }
  return fragment;
}

export function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : "Não foi possível concluir a operação.";
}
