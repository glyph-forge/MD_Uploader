/* EPUB Splitter — isolated module for Chrome extension
 * Port of chapter_splitter.py EPUB algorithm.
 * Does not modify the source File; returns a new EPUB Blob.
 *
 * Usage:
 *   import { splitEpubFile } from "./epub-splitter.js";
 *   const result = await splitEpubFile(file, {
 *     splitThreshold: 14000, targetSize: 8000, minPartSize: 6000
 *   }, { onProgress: p => console.log(p), onLog: s => console.log(s) });
 *   // result.blob, result.stats
 */

import { enc, dec, readZip, writeZip } from "./zip-utils.js";

const NS = {
  opf: "http://www.idpf.org/2007/opf",
  xhtml: "http://www.w3.org/1999/xhtml",
  ncx: "http://www.daisy.org/z3986/2005/ncx/",
  container: "urn:oasis:names:tc:opendocument:xmlns:container"
};
const BLOCK_TAGS = new Set([
  "p","div","section","article","blockquote","ul","ol","li","table","tr","td",
  "pre","hr","h1","h2","h3","h4","h5","h6"
]);

function normPath(path) {
  const stack = [];
  for (const p of String(path).replace(/\\/g, "/").split("/")) {
    if (!p || p === ".") continue;
    if (p === "..") stack.pop(); else stack.push(p);
  }
  return stack.join("/");
}
function dirname(path) { const i = path.lastIndexOf("/"); return i < 0 ? "" : path.slice(0, i); }
function joinPath(a, b) { return normPath(`${a}/${b}`); }
function relPath(fromFile, toFile) {
  const a = dirname(fromFile).split("/").filter(Boolean);
  const b = normPath(toFile).split("/").filter(Boolean);
  while (a.length && b.length && a[0] === b[0]) { a.shift(); b.shift(); }
  return [...a.map(() => ".."), ...b].join("/") || ".";
}
function xmlDoc(text, label) {
  const d = new DOMParser().parseFromString(text, "application/xml");
  if (d.querySelector("parsererror")) throw new Error(`Не удалось разобрать XML: ${label}`);
  return d;
}
function allByLocal(root, name) { return [...root.getElementsByTagNameNS("*", name)]; }
function attr(el, name) { return el?.getAttribute(name) || ""; }
function serializeXml(doc) { return new XMLSerializer().serializeToString(doc); }

function significantChildren(node) {
  return [...node.childNodes].filter(n =>
    n.nodeType === Node.ELEMENT_NODE || (n.nodeType === Node.TEXT_NODE && n.textContent.trim())
  );
}
function chooseSplitRoot(body) {
  let current = body;
  while (true) {
    const children = significantChildren(current);
    const tags = children.filter(n => n.nodeType === Node.ELEMENT_NODE);
    const texts = children.filter(n => n.nodeType === Node.TEXT_NODE);
    if (tags.length === 1 && !texts.length) {
      if (significantChildren(tags[0]).length >= 2) return tags[0];
      current = tags[0]; continue;
    }
    return current;
  }
}
function textLength(node) { return (node.textContent || "").replace(/\s+/g, " ").trim().length; }
function explodeText(text, target) {
  text = text.trim(); if (!text) return [];
  if (text.length <= Math.max(target,1)) return [text];
  const lines = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  if (lines.length > 1) return lines.flatMap(x => explodeText(x,target));
  const sentences = text.split(/(?<=[.!?…])\s+/).filter(Boolean);
  if (sentences.length > 1) return sentences.flatMap(x => explodeText(x,target));
  const words = text.split(/\s+/);
  if (words.length <= 1) {
    const out=[]; for(let i=0;i<text.length;i+=Math.max(target,1)) out.push(text.slice(i,i+Math.max(target,1)));
    return out;
  }
  const out=[]; let cur=[], len=0;
  for(const word of words) {
    const add=word.length+(cur.length?1:0);
    if(cur.length && len+add>target) { out.push(cur.join(" ")); cur=[word]; len=word.length; }
    else { cur.push(word); len+=add; }
  }
  if(cur.length) out.push(cur.join(" "));
  return out;
}
function assemble(units, target, min, joiner) {
  if (!units.length) return [];
  const n = units.length, jl = joiner.length;
  const lens = units.map(u => u.length);
  // suffix[i] — длина склейки units[i..]; считаем один раз, а не на каждом шаге (было O(n²)).
  const suffix = new Array(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i--) suffix[i] = lens[i] + (i < n - 1 ? jl + suffix[i + 1] : 0);
  const parts = [];
  let current = [], curLen = 0;
  for (let i = 0; i < n; i++) {
    const candLen = current.length ? curLen + jl + lens[i] : lens[i];
    const remaining = suffix[i + 1];
    if (current.length && candLen > target && curLen >= min && (!remaining || remaining >= min)) {
      parts.push(current); current = [units[i]]; curLen = lens[i];
    } else { current.push(units[i]); curLen = candLen; }
  }
  if (current.length) parts.push(current);
  if (parts.length > 1) {
    const last = parts[parts.length - 1];
    const lastLen = last.join(joiner).length;
    if (lastLen < min) parts[parts.length - 2].push(...parts.pop());
  }
  return parts;
}
function appendSuffix(title,n) { return `${title} (Часть ${n})`; }
function makeUniquePath(used, original, n) {
  const dir=dirname(original), file=original.split("/").pop(), dot=file.lastIndexOf(".");
  const stem=dot<0?file:file.slice(0,dot), ext=dot<0?"":file.slice(dot);
  let k=n, candidate;
  do { candidate=joinPath(dir,`${stem}_part${k++}${ext}`); } while(used.has(candidate));
  used.add(candidate); return candidate;
}
function serializeNode(node) { return new XMLSerializer().serializeToString(node); }
// В XHTML через XML-парсер не определены HTML-сущности (&nbsp; и др.): заменяем на числовые.
const HTML_ENTITIES = { nbsp:160, mdash:8212, ndash:8211, hellip:8230, laquo:171, raquo:187, lsquo:8216, rsquo:8217,
  ldquo:8220, rdquo:8221, bull:8226, middot:183, copy:169, reg:174, trade:8482, deg:176, times:215, thinsp:8201,
  ensp:8194, emsp:8195, shy:173, euro:8364, sect:167, para:182, sbquo:8218, bdquo:8222, prime:8242, Prime:8243 };
function fixHtmlEntities(source) {
  return source.replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (m, name) => HTML_ENTITIES[name] ? `&#${HTML_ENTITIES[name]};` : m);
}

const CONTAINER_TAGS = new Set(["div","section","article","main","blockquote"]);
const LIST_TAGS = new Set(["ul","ol"]);
// Раскладывает слишком большой блок на части, НЕ теряя разметку: контейнеры и списки раскрываются,
// таблицы и <pre> остаются целыми, и только длинный «листовой» абзац сводится к тексту.
function expandUnit(node, settings, out) {
  const limit = Math.max(settings.targetSize * 2, settings.targetSize + 1000);
  const text = (node.textContent || "").replace(/\s+/g, " ").trim();
  if (text.length <= limit) { out.push(serializeNode(node)); return; }
  const tag = node.nodeType === 1 ? node.localName.toLowerCase() : "";
  const kids = node.nodeType === 1 ? significantChildren(node) : [];
  if (kids.length && (CONTAINER_TAGS.has(tag) || LIST_TAGS.has(tag))) {
    const inner = [];
    for (const kid of kids) expandUnit(kid, settings, inner);
    if (tag === "blockquote" || LIST_TAGS.has(tag)) inner.forEach(u => out.push(`<${tag}>${u}</${tag}>`));
    else out.push(...inner);
    return;
  }
  if (tag === "table" || tag === "pre") { out.push(serializeNode(node)); return; }
  const outTag = tag && BLOCK_TAGS.has(tag) ? tag : "p";
  for (const chunk of explodeText(text, settings.targetSize)) out.push(`<${outTag}>${escapeXml(chunk)}</${outTag}>`);
}

function splitHtmlDocument(source, settings, usedPaths, originalPath) {
  const doc = new DOMParser().parseFromString(fixHtmlEntities(source), "application/xhtml+xml");
  if (doc.querySelector("parsererror")) throw new Error(`Некорректный XHTML: ${originalPath}`);
  const body = doc.getElementsByTagNameNS("*","body")[0];
  if (!body || textLength(body)<settings.splitThreshold) return null;
  const root=chooseSplitRoot(body);
  const originalTitle = ["h1","h2","h3","title"].map(t=>doc.getElementsByTagNameNS("*",t)[0]?.textContent?.replace(/\s+/g," ").trim()).find(Boolean) || "Глава";
  const heading = significantChildren(root).find(n=>n.nodeType===1 && /^h[1-3]$/i.test(n.localName));
  const headingName=heading?.localName || "h1";
  let children=significantChildren(root);
  if(children[0]?.nodeType===1 && /^h[1-3]$/i.test(children[0].localName)) children=children.slice(1);
  const units=[];
  for(const child of children) expandUnit(child, settings, units);
  const parts=assemble(units,settings.targetSize,settings.minPartSize,"\n\n");
  if(parts.length<=1) return null;
  const docs=[];
  for(let i=0;i<parts.length;i++) {
    const clone=doc.cloneNode(true);
    const cloneBody=clone.getElementsByTagNameNS("*","body")[0];
    let cloneRoot=cloneBody;
    // Locate the corresponding nested root by its child path.
    const path=[]; let n=root;
    while(n && n!==body) { const parent=n.parentNode; path.unshift([...parent.childNodes].indexOf(n)); n=parent; }
    for(const index of path) cloneRoot=cloneRoot.childNodes[index];
    while(cloneRoot.firstChild) cloneRoot.removeChild(cloneRoot.firstChild);
    const title=appendSuffix(originalTitle,i+1);
    const h=clone.createElementNS(cloneRoot.namespaceURI,headingName); h.textContent=title; cloneRoot.appendChild(h);
    const fragment=xmlDoc(`<root xmlns="${NS.xhtml}">${parts[i].join("\n")}</root>`, "разбитая глава");
    for(const child of [...fragment.documentElement.childNodes]) cloneRoot.appendChild(clone.importNode(child,true));
    const titleEl=clone.getElementsByTagNameNS("*","title")[0]; if(titleEl) titleEl.textContent=title;
    const internalPath=i===0?normPath(originalPath):makeUniquePath(usedPaths,originalPath,i+1);
    docs.push({internalPath,title,bytes:enc(new XMLSerializer().serializeToString(clone))});
  }
  return docs;
}
function escapeXml(s) { return s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;"); }
function resolveRef(base, href) {
  const clean=href.split("#",1)[0].split("?",1)[0];
  return clean?joinPath(dirname(base),decodeURIComponentSafe(clean)):normPath(base);
}
function decodeURIComponentSafe(s) { try{return decodeURIComponent(s);}catch{return s;} }

export async function splitEpubFile(file, settings, callbacks = {}) {
  settings = {
    splitThreshold: Math.max(1,Number(settings?.splitThreshold)||14000),
    targetSize: Math.max(1,Number(settings?.targetSize)||8000),
    minPartSize: Math.max(1,Number(settings?.minPartSize)||6000)
  };
  const log = callbacks.onLog || (()=>{}), progress=callbacks.onProgress||(()=>{});
  const zip=await readZip(file), decoder=new TextDecoder("utf-8");
  const container=xmlDoc(decoder.decode(await zip.read("META-INF/container.xml")),"container.xml");
  const rootfile=allByLocal(container,"rootfile").find(x=>attr(x,"full-path"));
  if(!rootfile) throw new Error("В container.xml не найден OPF.");
  const opfPath=normPath(decodeURIComponentSafe(attr(rootfile,"full-path")));
  const opf=xmlDoc(decoder.decode(await zip.read(opfPath)),opfPath);
  const opfRoot=opf.documentElement, opfNs=opfRoot.namespaceURI || NS.opf, opfDir=dirname(opfPath);
  const manifest=allByLocal(opf,"manifest")[0], spine=allByLocal(opf,"spine")[0];
  if(!manifest||!spine) throw new Error("В EPUB не найден manifest или spine.");
  const items=new Map();
  for(const item of allByLocal(manifest,"item")) {
    const id=attr(item,"id"), href=attr(item,"href"); if(!id||!href) continue;
    const path=joinPath(opfDir,decodeURIComponentSafe(href.split("#")[0]));
    items.set(id,{el:item,id,href,path,media:attr(item,"media-type"),properties:attr(item,"properties")});
  }
  const used=new Set(zip.entries.map(e=>normPath(e.name))), splitMap=new Map(), generatedIds=new Map();
  const updated=new Map(), additions=new Map();
  const refs=[...spine.children].filter(x=>x.localName==="itemref"), total=Math.max(1,refs.length);
  let splitChapters=0, unchangedChapters=0, outputChapters=0;
  for(let i=0;i<refs.length;i++) {
    const ref=refs[i], idref=attr(ref,"idref"), info=items.get(idref);
    if(!info || !/(html|xhtml)/i.test(info.media)) { progress(Math.round((i+1)/total*100)); continue; }
    if(/\bnav\b/i.test(info.properties) || /(?:^|\/)nav\.xhtml$/i.test(info.path)) { progress(Math.round((i+1)/total*100)); continue; }
    const source=decoder.decode(await zip.read(info.path));
    let docs;
    try { docs=splitHtmlDocument(source,settings,used,info.path); }
    catch(error) { log(`⚠ ${info.path.split("/").pop()}: пропущена (${error.message})`); docs=null; }
    if(!docs) { unchangedChapters++; progress(Math.round((i+1)/total*100)); continue; }
    splitChapters++; outputChapters+=docs.length; splitMap.set(info.path,docs); updated.set(info.path,docs[0].bytes);
    log(`✂ ${info.path.split("/").pop()} → ${docs.length} частей`);
    const ids=[];
    for(let p=1;p<docs.length;p++) {
      const newId=`${idref}_part${p+1}`; ids.push(newId);
      const item=opf.createElementNS(opfNs,"item");
      item.setAttribute("id",newId); item.setAttribute("href",relPath(opfPath,docs[p].internalPath));
      item.setAttribute("media-type",info.media);
      if(info.properties) item.setAttribute("properties",info.properties);
      manifest.appendChild(item); additions.set(docs[p].internalPath,docs[p].bytes);
    }
    generatedIds.set(idref,ids); progress(Math.round((i+1)/total*100));
  }
  if(!splitMap.size) {
    // Делить нечего — это не ошибка: новый EPUB не создаётся.
    return { blob:null, stats:{splitChapters:0,unchangedChapters,outputChapters:unchangedChapters}, filename:file.name.replace(/\.epub$/i,"")+"_split.epub" };
  }
  // Rebuild spine in original order, placing generated parts immediately after their source.
  for(const ref of refs) {
    const ids=generatedIds.get(attr(ref,"idref"))||[];
    for(const id of ids) {
      const nr=opf.createElementNS(opfNs,"itemref"); nr.setAttribute("idref",id);
      if(ref.hasAttribute("linear")) nr.setAttribute("linear",ref.getAttribute("linear"));
      ref.parentNode.insertBefore(nr,ref.nextSibling);
      // Keep order when multiple generated refs are inserted.
      let cursor=nr; for(const later of ids.slice(ids.indexOf(id)+1)) {
        const next=opf.createElementNS(opfNs,"itemref"); next.setAttribute("idref",later);
        if(ref.hasAttribute("linear")) next.setAttribute("linear",ref.getAttribute("linear"));
        cursor.parentNode.insertBefore(next,cursor.nextSibling); cursor=next;
      }
      break;
    }
  }
  // Update NCX and EPUB3 navigation references.
  for(const info of items.values()) {
    if(info.media==="application/x-dtbncx+xml") {
      const nav=xmlDoc(decoder.decode(await zip.read(info.path)),info.path); let changed=false;
      for(const point of allByLocal(nav,"navPoint")) {
        const content=allByLocal(point,"content").find(x=>x.hasAttribute("src"));
        if(!content) continue;
        const docs=splitMap.get(resolveRef(info.path,attr(content,"src"))); if(!docs) continue;
        const label=allByLocal(point,"text")[0]; if(label) label.textContent=docs[0].title;
        content.setAttribute("src",relPath(info.path,docs[0].internalPath)); changed=true;
        let cursor=point;
        for(let p=1;p<docs.length;p++) {
          const clone=point.cloneNode(true); clone.setAttribute("id",`${attr(point,"id")||"navPoint"}_part${p+1}`);
          const c=allByLocal(clone,"content")[0], t=allByLocal(clone,"text")[0];
          if(c) c.setAttribute("src",relPath(info.path,docs[p].internalPath)); if(t)t.textContent=docs[p].title;
          cursor.parentNode.insertBefore(clone,cursor.nextSibling); cursor=clone;
        }
      }
      if(changed) {
        allByLocal(nav,"navPoint").forEach((p,i)=>p.setAttribute("playOrder",String(i+1)));
        updated.set(info.path,enc(serializeXml(nav)));
      }
    }
    if(/\bnav\b/i.test(info.properties) || /(?:^|\/)nav\.xhtml$/i.test(info.path)) {
      const nav= new DOMParser().parseFromString(decoder.decode(await zip.read(info.path)),"application/xhtml+xml");
      if(nav.querySelector("parsererror")) continue;
      let changed=false;
      for(const a of [...nav.getElementsByTagNameNS("*","a")]) {
        if(!a.hasAttribute("href")) continue;
        const docs=splitMap.get(resolveRef(info.path,attr(a,"href"))); if(!docs) continue;
        a.textContent=docs[0].title; changed=true;
        const li=a.parentElement?.localName==="li"?a.parentElement:null;
        let cursor=li||a;
        for(let p=1;p<docs.length;p++) {
          const newA=nav.createElementNS(a.namespaceURI||NS.xhtml,"a");
          newA.setAttribute("href",relPath(info.path,docs[p].internalPath)); newA.textContent=docs[p].title;
          if(li) { const newLi=nav.createElementNS(li.namespaceURI||NS.xhtml,"li"); newLi.appendChild(newA); cursor.parentNode.insertBefore(newLi,cursor.nextSibling); cursor=newLi; }
          else { cursor.parentNode.insertBefore(newA,cursor.nextSibling); cursor=newA; }
        }
      }
      if(changed) updated.set(info.path,enc(serializeXml(nav)));
    }
  }
  updated.set(opfPath,enc(serializeXml(opf)));
  const output=[];
  for(const entry of zip.entries) {
    const data=updated.get(entry.name) || await zip.read(entry.name);
    output.push({name:entry.name,data});
  }
  for(const [name,data] of additions) output.push({name,data});
  const blob=await writeZip(output);
  outputChapters+=unchangedChapters;
  return {
    blob,
    stats:{splitChapters,unchangedChapters,outputChapters},
    filename:file.name.replace(/\.epub$/i,"")+"_split.epub"
  };
}
