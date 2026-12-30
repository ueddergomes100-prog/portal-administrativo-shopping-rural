// O que Shopee e Mercado Livre usam igual para montar um anúncio a partir do anúncio do portal: nome, peso,
// código de barras, o que falta preencher e as fotos (em JPG quadrado).
import fs from 'node:fs/promises';
import { badRequest, clean } from '../http.js';
import { imageFile } from '../media.js';
import { looksTruncatedBlob } from '../files.js';
import { MARKETS } from '../../public/shared/domain.js';

const BLOB_HOST = '.public.blob.vercel-storage.com'; // onde ficam as fotos enviadas ao portal
export const norm = value => plain(value).replace(/[^a-z0-9]+/g, ' ').trim();

// Guarda na memória as listas de fora (categorias, marcas…).
export function createCache(ttlMs) {
  const memo = new Map();
  return async function cached(key, load, ttl = ttlMs) {
    const hit = memo.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    const value = await load();
    memo.set(key, { at: Date.now(), value });
    return value;
  };
}

export const weightOf = c => Number(c.weightKg || (c.measureUnit === 'kg' ? c.measureValue : 0)) || 0;
export function barcodeOf(item) {
  // Vendendo a embalagem, vale o código dela; nunca o da unidade.
  const code = String((item.sellAs ? item.sellAs.barcode : item.productSnapshot?.barcode) || '').replace(/\D/g, '');
  return [8, 12, 13, 14].includes(code.length) ? code : '';
}

// Nome que cabe no limite, cortado numa palavra inteira. Se o corte levaria embora o tamanho ("15 kg"),
// ele vai para o fim: é o que o cliente mais procura.
const SIZE = /\b\d+(?:[.,]\d+)?\s?(?:kg|g|gr|mg|ml|litros?|lt?|cm|mm|m|un|unidades|comprimidos)\b/gi;
export function shortName(title, max = 120) {
  const text = String(title || '').trim();
  if (text.length <= max) return text;
  const cutAt = limit => {
    const space = text.lastIndexOf(' ', limit);
    return text.slice(0, space > limit / 2 ? space : limit).replace(/[\s,;:–-]+$/, '');
  };
  const short = cutAt(max);
  const size = (text.match(SIZE) || []).at(-1);
  return !size || short.includes(size) ? short : `${cutAt(max - size.length - 1)} ${size}`;
}

// O que falta no anúncio do portal. O texto e as fotos passam pela aprovação; peso e medidas (missingBox)
// a pessoa completa na própria tela de colocar à venda.
export function missingText(item) {
  const c = item.content || {};
  const missing = [];
  if (!c.title) missing.push('nome do produto');
  if (!c.description) missing.push('descrição');
  if (!c.imageRefs?.length) missing.push('pelo menos uma foto');
  return missing;
}
export function missingBox(item) {
  const c = item.content || {};
  return [weightOf(c) ? '' : 'peso', c.heightCm && c.widthCm && c.lengthCm ? '' : 'medidas da embalagem (altura, largura e comprimento)'].filter(Boolean);
}

// Código de barras só quando é de verdade: os marketplaces recusam número errado, e os que começam
// com 2 são etiquetas internas da loja.
export function validGtin(code) {
  if (!code || (code.length === 13 && code[0] === '2')) return '';
  const digits = [...code].map(Number);
  const check = digits.pop();
  const sum = digits.reverse().reduce((total, n, i) => total + n * (i % 2 ? 1 : 3), 0);
  return (10 - (sum % 10)) % 10 === check ? code : '';
}

// Remédio de animal e veneno: os marketplaces proíbem ou pedem autorização. Só pelo nome, então é indício.
export const REGULATED = /vermifug|anti ?-?pulga|carrapat|bernicid|bicheira|antibiotic|injetave|vacina|ivermectin|doramectin|medicament|herbicid|inseticid|formicid|raticid|fungicid|acaricid|cupinicid|glifosat|agrotoxic|veneno/;
export const plain = text => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// Foto guardada no portal (e com o endereço inteiro): é a única que dá para mandar.
export function ownPhoto(ref) {
  if (!/^https:\/\//.test(ref)) return !!imageFile(ref);
  return new URL(ref).hostname.endsWith(BLOB_HOST) && !looksTruncatedBlob(ref);
}

export async function photoBytes(ref) {
  if (/^https:\/\//.test(ref)) {
    // Só as fotos do próprio portal: o servidor não busca endereços de fora.
    if (!new URL(ref).hostname.endsWith(BLOB_HOST)) throw badRequest('Uma das fotos não está guardada no portal. Envie a foto de novo.');
    const response = await fetch(ref, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (!response?.ok) throw badRequest('Não consegui abrir uma das fotos do anúncio. Confira as fotos.');
    return Buffer.from(await response.arrayBuffer());
  }
  const file = imageFile(ref);
  if (!file) throw badRequest('Não achei uma das fotos do anúncio no servidor.');
  return fs.readFile(file.full);
}

// Eles só aceitam JPG e PNG, e mostram tudo quadrado: foto inteira num quadrado branco, em JPG.
export async function squareJpeg(bytes) {
  const { default: sharp } = await import('sharp');
  return sharp(bytes).rotate().resize(1200, 1200, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).jpeg({ quality: 88 }).toBuffer();
}

// ---------------------------------------------------------------------------
// Características que a categoria obriga: { id, name, type: choice | choices | text, custom, units, options }
// ---------------------------------------------------------------------------
export const optionOf = (attribute, value) => attribute?.options.find(o => String(o.id) === String(value) || norm(o.name) === norm(value));

// Confere o que foi preenchido contra as listas do marketplace. raw: { id: { values, unit } }.
export function readAttributes(list, raw = {}, market) {
  const missing = [];
  const chosen = [];
  for (const attribute of list) {
    const given = raw?.[attribute.id] || {};
    const values = [].concat(given.values ?? []).map(v => clean.text(v, { max: 200 })).filter(Boolean);
    if (!values.length) { missing.push(attribute.name); continue; }
    if (attribute.options.length && !attribute.custom && values.some(v => !optionOf(attribute, v))) throw badRequest(`Escolha uma opção da lista em “${attribute.name}”.`);
    chosen.push({ id: attribute.id, name: attribute.name, values, unit: attribute.units.includes(given.unit) ? given.unit : attribute.units[0] || '' });
  }
  if (missing.length) throw badRequest(`Nesta categoria ${MARKETS[market].the} também pede: ${missing.join(', ')}. Abra o anúncio e toque em “Colocar à venda ${MARKETS[market].at}”.`);
  return chosen;
}

// No automático: a IA preenche as que ficaram em branco, só com o que o anúncio diz. O que ela não souber
// continua em branco, e readAttributes avisa a pessoa.
export async function fillBlanks(item, attributes, pick) {
  const blank = attributes.filter(a => !a.values.length);
  if (!blank.length || !pick) return;
  const answers = await pick(item, blank).catch(() => ({}));
  for (const attribute of blank) {
    const { value = '', unit = '' } = answers[attribute.id] || {};
    const option = optionOf(attribute, value);
    if (option) attribute.values = [String(option.id)];
    // Medida que não está na lista fica em branco: 15 kg não pode virar 15 g.
    else if (value && (attribute.custom || !attribute.options.length) && (!attribute.units.length || attribute.units.includes(unit))) Object.assign(attribute, { values: [value], unit });
  }
}
