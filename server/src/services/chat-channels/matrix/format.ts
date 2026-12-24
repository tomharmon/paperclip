import { parseMarkdown, type Root } from "chat";

type Node = { type: string; children?: Node[]; value?: string; url?: string; alt?: string | null; depth?: number; ordered?: boolean | null; start?: number | null; lang?: string | null };

/** Homeservers reject events over 65,536 bytes. Encryption adds about a third. */
export const MATRIX_MAX_CONTENT_BYTES = 40_000;

const escape = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function safeHref(url: string | undefined): string | null {
  return url && /^(https?:|mailto:)/i.test(url) ? url : null;
}

function render(node: Node): string {
  const children = () => (node.children ?? []).map(render).join("");
  switch (node.type) {
    case "root": return children();
    case "text": return escape(node.value ?? "").replace(/\n/g, "<br/>");
    case "paragraph": return `<p>${children()}</p>`;
    case "heading": return `<h${node.depth ?? 1}>${children()}</h${node.depth ?? 1}>`;
    case "strong": return `<strong>${children()}</strong>`;
    case "emphasis": return `<em>${children()}</em>`;
    case "delete": return `<del>${children()}</del>`;
    case "inlineCode": return `<code>${escape(node.value ?? "")}</code>`;
    case "code": {
      const language = node.lang && /^[\w+#.-]+$/.test(node.lang) ? ` class="language-${node.lang}"` : "";
      return `<pre><code${language}>${escape(node.value ?? "")}</code></pre>`;
    }
    case "blockquote": return `<blockquote>${children()}</blockquote>`;
    case "list": return node.ordered
      ? `<ol${node.start && node.start !== 1 ? ` start="${node.start}"` : ""}>${children()}</ol>`
      : `<ul>${children()}</ul>`;
    case "listItem": return `<li>${children()}</li>`;
    case "link": {
      const href = safeHref(node.url);
      return href ? `<a href="${escape(href)}">${children()}</a>` : children();
    }
    case "image": {
      const href = safeHref(node.url);
      const label = escape(node.alt || node.url || "image");
      return href ? `<a href="${escape(href)}">${label}</a>` : label;
    }
    case "break": return "<br/>";
    case "thematicBreak": return "<hr/>";
    case "table": {
      const [head, ...rows] = node.children ?? [];
      const row = (item: Node, cell: "th" | "td") =>
        `<tr>${(item.children ?? []).map((entry) => `<${cell}>${(entry.children ?? []).map(render).join("")}</${cell}>`).join("")}</tr>`;
      return `<table>${head ? `<thead>${row(head, "th")}</thead>` : ""}<tbody>${rows.map((item) => row(item, "td")).join("")}</tbody></table>`;
    }
    // Raw HTML is shown as text; nothing an agent writes becomes markup.
    default: return node.value === undefined ? children() : escape(node.value);
  }
}

export function markdownToMatrixHtml(markdown: string | Root): string {
  return render((typeof markdown === "string" ? parseMarkdown(markdown) : markdown) as unknown as Node);
}

export function matrixTextContent(markdown: string): Record<string, unknown> {
  const content = {
    msgtype: "m.text",
    body: markdown,
    format: "org.matrix.custom.html",
    formatted_body: markdownToMatrixHtml(markdown),
    // Agent text must not notify people it happens to name.
    "m.mentions": {},
  };
  if (Buffer.byteLength(JSON.stringify(content)) <= MATRIX_MAX_CONTENT_BYTES) return content;
  return { msgtype: "m.text", body: markdown, "m.mentions": {} };
}

/** Split on paragraph, then line, then word boundaries, keeping code fences closed. */
export function splitMatrixText(markdown: string, maxBytes = MATRIX_MAX_CONTENT_BYTES - 1_000): string[] {
  const size = (value: string) => Buffer.byteLength(JSON.stringify(value));
  const parts: string[] = [];
  let rest = markdown;
  while (size(rest) > maxBytes) {
    let end = Math.min(rest.length, maxBytes);
    while (size(rest.slice(0, end)) > maxBytes - 16) end = Math.floor(end * 0.9);
    const window = rest.slice(0, end);
    const at = ["\n\n", "\n", " "].map((boundary) => window.lastIndexOf(boundary)).find((index) => index > end / 2);
    let cut = at ?? end;
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1] ?? "")) cut -= 1;
    let part = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\s*\n/, "");
    const fences = part.match(/^```.*$/gm) ?? [];
    if (fences.length % 2 === 1) {
      part += "\n```";
      rest = `${fences.at(-1)!.slice(0, 40)}\n${rest}`;
    }
    parts.push(part);
  }
  if (rest.trim() || parts.length === 0) parts.push(rest);
  return parts;
}
