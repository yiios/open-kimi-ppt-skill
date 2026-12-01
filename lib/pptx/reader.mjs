import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { unzipSync } from "fflate";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";

const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export class PptxArchive {
  constructor(source) {
    this.file = typeof source === "string" ? source : null;
    this.entries = typeof source === "string"
      ? unzipSync(new Uint8Array(readFileSync(source)))
      : source;
    this.files = new Map(Object.entries(this.entries));
    this.xmlCache = new Map();
  }

  static fromFiles(files) {
    return new PptxArchive(files);
  }

  has(name) {
    return this.files.has(name);
  }

  raw(name) {
    const value = this.files.get(name);
    if (!value) throw new Error(`missing PPTX part: ${name}`);
    return value;
  }

  text(name) {
    return new TextDecoder().decode(this.raw(name));
  }

  xml(name) {
    if (!this.xmlCache.has(name)) {
      const errors = [];
      const document = new DOMParser({
        onError: (_level, message) => errors.push(String(message)),
      }).parseFromString(this.text(name), "application/xml");
      const errorNode = document.getElementsByTagName("parsererror")[0];
      if (errorNode || errors.length) {
        throw new Error(`invalid XML in ${name}: ${errors[0] || errorNode?.textContent || "parse error"}`);
      }
      this.xmlCache.set(name, document);
    }
    return this.xmlCache.get(name);
  }

  relatedPart(partPath, relationshipId) {
    if (!relationshipId) return null;
    const relPath = relationshipPath(partPath);
    if (!this.has(relPath)) return null;
    const rels = childElements(this.xml(relPath).documentElement, "Relationship");
    const relation = rels.find((item) => item.getAttribute("Id") === relationshipId);
    if (!relation) return null;
    const target = relation.getAttribute("Target");
    if (!target) return null;
    if (relation.getAttribute("TargetMode") === "External") return { target, external: true };
    return { target: resolvePartTarget(partPath, target), external: false };
  }

  relationships(partPath) {
    const relPath = relationshipPath(partPath);
    if (!this.has(relPath)) return [];
    return childElements(this.xml(relPath).documentElement, "Relationship").map((node) => {
      const target = node.getAttribute("Target") || "";
      return {
        id: node.getAttribute("Id") || "",
        type: node.getAttribute("Type") || "",
        target,
        external: node.getAttribute("TargetMode") === "External",
        part: node.getAttribute("TargetMode") === "External" ? target : resolvePartTarget(partPath, target),
      };
    });
  }

  serialize(node) {
    return new XMLSerializer().serializeToString(node);
  }
}

export function relationshipPath(partPath) {
  const dir = posix.dirname(partPath);
  const base = posix.basename(partPath);
  return posix.join(dir, "_rels", `${base}.rels`);
}

export function resolvePartTarget(partPath, target) {
  if (target.startsWith("/")) return target.slice(1);
  return posix.normalize(posix.join(posix.dirname(partPath), target));
}

export function childElements(node, localName = null) {
  const out = [];
  if (!node?.childNodes) return out;
  for (let i = 0; i < node.childNodes.length; i += 1) {
    const child = node.childNodes[i];
    if (child.nodeType !== 1) continue;
    if (!localName || child.localName === localName || child.nodeName === localName) out.push(child);
  }
  return out;
}

export function firstChild(node, localName) {
  return childElements(node, localName)[0] || null;
}

export function descendants(node, localName) {
  const out = [];
  if (!node?.getElementsByTagNameNS) return out;
  const nodes = node.getElementsByTagNameNS("*", localName);
  for (let i = 0; i < nodes.length; i += 1) out.push(nodes[i]);
  return out;
}

export function attr(node, name, namespace = null) {
  if (!node) return null;
  return namespace ? node.getAttributeNS(namespace, name) : node.getAttribute(name);
}

export function relEmbed(node) {
  return attr(node, "embed", REL_NS) || node?.getAttribute("r:embed") || null;
}

export function relId(node) {
  return attr(node, "id", REL_NS) || node?.getAttribute("r:id") || null;
}

export function textOf(node) {
  if (!node) return "";
  return [...node.childNodes]
    .filter((child) => child.nodeType === 3 || child.nodeType === 4)
    .map((child) => child.nodeValue || "")
    .join("");
}

export function allText(node) {
  if (!node) return "";
  const texts = descendants(node, "t");
  return texts.map((item) => item.textContent || "").join("");
}
