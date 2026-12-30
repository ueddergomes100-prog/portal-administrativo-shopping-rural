// Monta o anúncio da Shopee a partir do anúncio do portal: categoria, marca, características
// obrigatórias, fotos, envio e dados da nota. Quem chama é queue.js, que cuida de permissão, etapa e
// do registro em listings.shopee. O que a pessoa escolheu fica em item.shopee, para a próxima vez.
import fs from 'node:fs/promises';
import { badRequest, clean } from '../http.js';
import { imageFile } from '../media.js';
import { looksTruncatedBlob } from '../files.js';
import { shopCall, uploadImage, linkedShopId } from '../integrations/shopee.js';

const MAX_PHOTOS = 9;
const NAME_MAX = 120;
const BLOB_HOST = '.public.blob.vercel-storage.com'; // onde ficam as fotos enviadas ao portal
const norm = value => String(value ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Listas da Shopee (categorias, marcas…) mudam pouco e são grandes: guardadas na memória.
const LISTS_MS = 6 * 3600_000;
const memo = new Map();
async function cached(key, load, ttl = LISTS_MS) {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await load();
  memo.set(key, { at: Date.now(), value });
  return value;
}

// ---------------------------------------------------------------------------
// Listas da Shopee
// ---------------------------------------------------------------------------
// Só as categorias finais (nas outras não dá para anunciar), com o caminho inteiro no nome.
function categories() {
  return cached('categories', async () => {
    const { category_list: list = [] } = await shopCall('/api/v2/product/get_category');
    const byId = new Map(list.map(c => [c.category_id, c]));
    const path = category => {
      const names = [];
      for (let at = category, depth = 0; at && depth < 8; at = byId.get(at.parent_category_id), depth++) names.unshift(at.display_category_name || at.original_category_name || '');
      return names.join(' › ');
    };
    return list.filter(c => !c.has_children).map(c => ({ id: c.category_id, path: path(c) }));
  });
}

export async function searchCategories(search) {
  const terms = norm(search).split(' ').filter(Boolean);
  if (!terms.length) return [];
  return (await categories()).filter(c => { const text = norm(c.path); return terms.every(t => text.includes(t)); }).slice(0, 40);
}

async function suggestedCategories(name) {
  if (!name) return [];
  const { category_id: ids = [] } = await shopCall('/api/v2/product/category_recommend', { query: { item_name: name } }).catch(() => ({}));
  const byId = new Map((await categories()).map(c => [c.id, c]));
  return [].concat(ids).map(id => byId.get(id)).filter(Boolean).slice(0, 5);
}

function brands(categoryId) {
  return cached(`brands:${categoryId}`, async () => {
    const list = [];
    let offset = 0;
    for (let page = 0; page < 30; page++) {
      const r = await shopCall('/api/v2/product/get_brand_list', { query: { offset, page_size: 100, category_id: categoryId, status: 1 } });
      list.push(...(r.brand_list || []).map(b => ({ id: b.brand_id, name: b.original_brand_name || b.display_brand_name || '' })));
      if (!r.has_next_page) break;
      offset = r.next_offset;
    }
    return list.filter(b => b.id && b.name);
  });
}

// Características que a categoria obriga a preencher. type: choice | choices | text.
// (input_type da Shopee: 1 lista, 2 lista ou texto, 3 texto, 4 várias da lista, 5 várias ou texto.)
const ATTRIBUTE_TYPES = { 1: 'choice', 2: 'choice', 3: 'text', 4: 'choices', 5: 'choices' };
function requiredAttributes(categoryId) {
  return cached(`attributes:${categoryId}`, async () => {
    const { list = [] } = await shopCall('/api/v2/product/get_attribute_tree', { query: { category_id_list: categoryId } });
    return (list[0]?.attribute_tree || []).filter(a => a.mandatory).map(a => ({
      id: a.attribute_id, name: a.name || `Característica ${a.attribute_id}`,
      type: ATTRIBUTE_TYPES[a.attribute_info?.input_type] || 'text',
      custom: [2, 3, 5].includes(a.attribute_info?.input_type), // aceita um valor escrito à mão
      units: a.attribute_info?.attribute_unit_list || [],
      options: (a.attribute_value_list || []).map(v => ({ id: v.value_id, name: [v.name, v.value_unit].filter(Boolean).join(' ') }))
    }));
  });
}

// Envios ligados na loja que aceitam o peso e o tamanho da caixa. Os de mask_channel_id diferente de 0
// são partes de outro envio: a Shopee não aceita escolher direto.
async function shippingFor(weight, dims) {
  const { logistics_channel_list: list = [] } = await cached('logistics', () => shopCall('/api/v2/logistics/get_channel_list'), 5 * 60_000);
  const enabled = list.filter(c => c.enabled && !c.mask_channel_id && c.fee_type !== 'SIZE_SELECTION');
  const sides = [dims.package_length, dims.package_width, dims.package_height].sort((a, b) => b - a);
  const fits = enabled.filter(c => {
    const w = c.weight_limit || {};
    const d = c.item_max_dimension || {};
    if (w.item_max_weight > 0 && weight > w.item_max_weight) return false;
    if (w.item_min_weight > 0 && weight < w.item_min_weight) return false;
    if (d.dimension_sum > 0 && sides[0] + sides[1] + sides[2] > d.dimension_sum) return false;
    const max = [d.length, d.width, d.height].map(n => Number(n) || 0).sort((a, b) => b - a);
    return sides.every((side, i) => !max[i] || side <= max[i]);
  });
  if (!enabled.length) throw badRequest('A loja não tem nenhum envio ligado na Shopee. Ligue em Configurações de envio, no painel da Shopee.');
  if (!fits.length) throw badRequest(`Nenhum envio ligado na Shopee aceita este peso e tamanho (${String(weight).replace('.', ',')} kg, caixa ${sides.join('×')} cm). Confira as medidas da embalagem.`);
  return fits.map(c => ({ logistic_id: c.logistics_channel_id, enabled: true }));
}

// ---------------------------------------------------------------------------
// Dados do anúncio
// ---------------------------------------------------------------------------
export const weightOf = c => Number(c.weightKg || (c.measureUnit === 'kg' ? c.measureValue : 0)) || 0;
export function barcodeOf(item) {
  // Vendendo a embalagem, vale o código dela; nunca o da unidade.
  const code = String((item.sellAs ? item.sellAs.barcode : item.productSnapshot?.barcode) || '').replace(/\D/g, '');
  return [8, 12, 13, 14].includes(code.length) ? code : '';
}

export function shortName(title) {
  const text = String(title || '').trim();
  if (text.length <= NAME_MAX) return text;
  const space = text.lastIndexOf(' ', NAME_MAX);
  return text.slice(0, space > 60 ? space : NAME_MAX).trim();
}

// O que falta no anúncio do portal para a Shopee aceitar. O texto e as fotos passam pela aprovação;
// peso e medidas (missingBox) a pessoa completa na própria tela da Shopee.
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

// Nome escolhido antes vale enquanto o título do portal não mudar.
const nameFor = item => (item.shopee?.name && item.shopee.nameFrom === item.content?.title ? item.shopee.name : shortName(item.content?.title || item.productSnapshot?.name));

// Aproveita os "Detalhes" e a marca do anúncio para já vir preenchido o que der.
function guessAttribute(attribute, item) {
  const saved = item.shopee?.attributes?.find(a => a.id === attribute.id);
  if (saved) return { values: saved.values, unit: saved.unit || '' };
  const c = item.content || {};
  const label = norm(attribute.name);
  const known = (c.specs || []).find(s => norm(s.label) === label)?.value || (label === 'marca' ? c.brand : '');
  if (!known) return { values: [], unit: '' };
  if (attribute.type === 'text') return { values: attribute.units.length ? [] : [known], unit: '' };
  const option = attribute.options.find(o => norm(o.name) === norm(known));
  return { values: option ? [String(option.id)] : [], unit: '' };
}

// Tela "Colocar à venda na Shopee": sugestões prontas para conferir. `categoryId`: a pessoa trocou.
export async function listingForm(item, { categoryId } = {}) {
  const name = nameFor(item);
  const [suggested, all] = await Promise.all([suggestedCategories(name), categories()]);
  const wanted = Number(categoryId) || item.shopee?.categoryId || suggested[0]?.id;
  const category = all.find(c => c.id === wanted) || null;
  let brand = '';
  let brandNames = [];
  let attributes = [];
  if (category) {
    const [brandList, attributeList] = await Promise.all([brands(category.id), requiredAttributes(category.id)]);
    const before = item.shopee?.categoryId === category.id ? item.shopee.brand : null;
    brand = before ? before.name : brandList.find(b => norm(b.name) === norm(item.content?.brand))?.name || '';
    brandNames = brandList.map(b => b.name);
    attributes = attributeList.map(a => ({ ...a, ...guessAttribute(a, item) }));
  }
  const { heightCm = null, widthCm = null, lengthCm = null } = item.content || {};
  const box = { weightKg: weightOf(item.content || {}) || null, heightCm, widthCm, lengthCm, estimated: item.agent?.dimsEstimated === true };
  return { missing: missingText(item), box, name, nameMax: NAME_MAX, category, suggested, brand, brandNames, attributes, tax: item.shopee?.tax || {} };
}

const optionOf = (attribute, value) => attribute?.options.find(o => String(o.id) === value || norm(o.name) === norm(value));

function readAttributes(list, raw = {}) {
  const missing = [];
  const chosen = [];
  for (const attribute of list) {
    const given = raw?.[attribute.id] || {};
    const values = [].concat(given.values ?? []).map(v => clean.text(v, { max: 200 })).filter(Boolean);
    if (!values.length) { missing.push(attribute.name); continue; }
    if (attribute.options.length && !attribute.custom && values.some(v => !optionOf(attribute, v))) throw badRequest(`Escolha uma opção da lista em “${attribute.name}”.`);
    chosen.push({ id: attribute.id, name: attribute.name, values, unit: attribute.units.includes(given.unit) ? given.unit : attribute.units[0] || '' });
  }
  if (missing.length) throw badRequest(`Nesta categoria a Shopee também pede: ${missing.join(', ')}. Abra o anúncio e toque em “Colocar à venda na Shopee”.`);
  return chosen;
}

const attributePayload = (chosen, list) => chosen.map(a => ({
  attribute_id: a.id,
  attribute_value_list: a.values.map(v => {
    const option = optionOf(list.find(x => x.id === a.id), v);
    return option ? { value_id: option.id } : { value_id: 0, original_value_name: v, ...(a.unit ? { value_unit: a.unit } : {}) };
  })
}));

// Dados da nota (fiscais). Nada é inventado: só vai o que a pessoa escreveu.
const TAX = [
  ['ncm', 'NCM', /^\d{8}$/, '8 números'], ['cest', 'CEST', /^\d{7}$/, '7 números'],
  ['same_state_cfop', 'CFOP dentro do estado', /^\d{4}$/, '4 números'], ['diff_state_cfop', 'CFOP para outro estado', /^\d{4}$/, '4 números'],
  ['csosn', 'CSOSN', /^\d{3}$/, '3 números'], ['origin', 'Origem', /^[0-8]$/, 'um número de 0 a 8'],
  ['measure_unit', 'Unidade na nota', /^[A-Z0-9]{1,6}$/, 'ex.: UN, KG']
];
function readTax(raw) {
  const tax = {};
  for (const [key, label, pattern, hint] of TAX) {
    const value = String(raw?.[key] ?? '').trim().toUpperCase().replace(/[.\s-]/g, '');
    if (!value) continue;
    if (!pattern.test(value)) throw badRequest(`${label}: confira o valor (${hint}).`);
    tax[key] = value;
  }
  return tax;
}

// Escolhas da pessoa (ou, com `auto`, as sugestões) conferidas contra as listas da Shopee.
export async function readChoices(item, input = {}) {
  const text = missingText(item);
  if (text.length) throw badRequest(`Para vender na Shopee falta preencher em “Texto e fotos do anúncio”: ${text.join(', ')}.`);
  const box = missingBox(item);
  if (box.length) throw badRequest(`Para vender na Shopee falta: ${box.join(' e ')}. Abra o anúncio e toque em “Colocar à venda na Shopee” para preencher.`);
  let given = input;
  if (input.auto === true) {
    const form = await listingForm(item);
    if (!form.category) throw badRequest('A Shopee não sugeriu uma categoria. Abra o anúncio e escolha a categoria.');
    given = { name: form.name, categoryId: form.category.id, brand: form.brand, tax: form.tax, attributes: Object.fromEntries(form.attributes.map(a => [a.id, a])) };
  }
  const name = clean.text(given.name, { required: true, max: NAME_MAX, label: 'Nome na Shopee' });
  const category = (await categories()).find(c => c.id === Number(given.categoryId));
  if (!category) throw badRequest('Escolha a categoria do produto na Shopee.');
  const [brandList, attributeList] = await Promise.all([brands(category.id), requiredAttributes(category.id)]);
  const brandName = clean.text(given.brand, { max: 120, label: 'Marca' });
  const brand = brandName ? brandList.find(b => norm(b.name) === norm(brandName)) : { id: 0, name: '' };
  if (!brand) throw badRequest(`A marca “${brandName}” não está na lista da Shopee para esta categoria. Escolha da lista ou deixe em branco (vai como “sem marca”).`);
  return {
    name, nameFrom: item.content.title, categoryId: category.id, categoryPath: category.path,
    brand: { id: brand.id, name: brand.name }, attributes: readAttributes(attributeList, given.attributes), tax: readTax(given.tax)
  };
}

// ---------------------------------------------------------------------------
// Fotos
// ---------------------------------------------------------------------------
// Foto guardada no portal (e com o endereço inteiro): é a única que dá para mandar à Shopee.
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

// A Shopee só aceita JPG e PNG, e mostra tudo quadrado: foto inteira num quadrado branco, em JPG.
export async function squareJpeg(bytes) {
  const { default: sharp } = await import('sharp');
  return sharp(bytes).rotate().resize(1200, 1200, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).jpeg({ quality: 88 }).toBuffer();
}

const uploadPhotos = refs => Promise.all((refs || []).slice(0, MAX_PHOTOS).map(async ref => uploadImage(await squareJpeg(await photoBytes(ref)))));

// ---------------------------------------------------------------------------
// Criar e atualizar
// ---------------------------------------------------------------------------
async function contentPayload(item, choices) {
  const c = item.content;
  const weight = weightOf(c);
  const up = n => Math.max(1, Math.ceil(Number(n) || 1));
  const dims = { package_length: up(c.lengthCm), package_width: up(c.widthCm), package_height: up(c.heightCm) };
  const [logistic, attributes] = await Promise.all([shippingFor(weight, dims), requiredAttributes(choices.categoryId)]);
  const images = await uploadPhotos(c.imageRefs); // por último: é a parte demorada
  return {
    logistic_info: logistic,
    item_name: choices.name, description: c.description, category_id: choices.categoryId,
    image: { image_id_list: images }, weight, dimension: dims, condition: 'NEW',
    brand: { brand_id: choices.brand.id, original_brand_name: choices.brand.name || 'NoBrand' },
    attribute_list: attributePayload(choices.attributes, attributes),
    item_sku: String(item.productSnapshot?.sku || item.productId).slice(0, 100),
    gtin_code: barcodeOf(item) || '00', // "00": sem código de barras
    ...(Object.keys(choices.tax).length ? { tax_info: choices.tax } : {})
  };
}

export async function createItem(item, choices, { price, stock }) {
  const body = await contentPayload(item, choices);
  const { item_id: itemId } = await shopCall('/api/v2/product/add_item', {
    method: 'POST', timeoutMs: 60_000, body: { ...body, original_price: price, seller_stock: [{ stock }], item_status: 'NORMAL' }
  }).catch(error => {
    // Sem resposta: mandar de novo sem olhar criaria dois anúncios iguais.
    if (error.uncertain) throw badRequest('A Shopee não respondeu a tempo, e o anúncio pode ter sido criado. Olhe em “Meus produtos” no painel da Shopee: se ele estiver lá, toque em “Já anunciei” e cole o link. Se não estiver, mande de novo.');
    throw error;
  });
  if (!itemId) throw badRequest('A Shopee não devolveu o número do anúncio. Confira no painel da Shopee antes de tentar de novo.');
  return String(itemId);
}

// Nome, texto, fotos, medidas… (preço, estoque e pausa ficam com shopee-sync.js).
export async function updateItem(item, choices, itemId) {
  const body = await contentPayload(item, choices);
  await shopCall('/api/v2/product/update_item', { method: 'POST', body: { item_id: Number(itemId), ...body }, timeoutMs: 60_000 });
}

// Depois de "Corrigir anúncio" e aprovar de novo: mesmas escolhas, com o texto e as fotos novos.
export const savedChoices = item => ({ ...item.shopee, name: nameFor(item), nameFrom: item.content?.title });

// Anúncio que já existe na Shopee: { exists, hasVariations }.
export async function inspectItem(itemId) {
  const { item_list: list = [] } = await shopCall('/api/v2/product/get_item_base_info', { query: { item_id_list: [itemId] } });
  const found = list.find(i => String(i.item_id) === String(itemId));
  return { exists: !!found && ['NORMAL', 'UNLIST', 'REVIEWING'].includes(found.item_status), hasVariations: !!found?.has_model };
}

export const shopeeItemUrl = async itemId => `https://shopee.com.br/product/${await linkedShopId()}/${itemId}`;

// Número do anúncio a partir do link colado (…-i.<loja>.<anúncio> ou /product/<loja>/<anúncio>) ou digitado.
export function parseItemRef(url, externalId) {
  const match = String(url || '').match(/(?:[-/]i\.|\/product\/)(\d+)[./](\d+)/);
  if (match) return { shopId: match[1], itemId: match[2] };
  const typed = String(externalId || '').trim();
  return /^\d{6,20}$/.test(typed) ? { shopId: null, itemId: typed } : null;
}
