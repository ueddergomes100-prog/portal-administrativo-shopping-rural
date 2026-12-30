// Monta o anúncio do Mercado Livre a partir do anúncio do portal: categoria, marca, características, fotos,
// embalagem e tipo de anúncio. Quem chama é queue.js, que cuida de permissão, etapa e do registro em
// listings.mercadolivre. O que a pessoa escolheu fica em item.mercadolivre, para a próxima vez.
import { badRequest, clean } from '../http.js';
import {
  norm, createCache, weightOf, barcodeOf, validGtin, shortName, missingText, missingBox, photoBytes, squareJpeg, optionOf, readAttributes, fillBlanks
} from './market-content.js';
import { sellerCall, uploadPicture, linkedSellerId } from '../integrations/mercadolivre.js';

const NAME_MAX = 60;
const cached = createCache(6 * 3600_000);
// Clássico é o padrão por ter a comissão menor; a pessoa troca na tela, e a escolha vale para os próximos.
export const LISTING_TYPES = [['gold_special', 'Clássico (comissão menor)'], ['gold_pro', 'Premium (parcela sem juros, comissão maior)']];

// ---------------------------------------------------------------------------
// Listas do Mercado Livre
// ---------------------------------------------------------------------------
function categoryOf(id) {
  if (!/^MLB\d+$/.test(String(id || ''))) return null;
  return cached(`category:${id}`, async () => {
    const c = await sellerCall(`/categories/${id}`).catch(error => { if (error.code === 'http_404') return null; throw error; });
    if (!c) return null;
    const { settings = {} } = c;
    return {
      id: c.id, path: (c.path_from_root || []).map(p => p.name).join(' › ') || c.name,
      sells: !c.children_categories?.length && settings.listing_allowed !== false,
      nameMax: settings.max_title_length || NAME_MAX, photosMax: settings.max_pictures_per_item || 10, textMax: settings.max_description_length || 50_000
    };
  });
}

// O próprio Mercado Livre diz a categoria a partir do nome, já com algumas características.
const predict = name => cached(`predict:${norm(name)}`, async () => {
  const list = await sellerCall('/sites/MLB/domain_discovery/search', { query: { q: name, limit: 8 } });
  return Array.isArray(list) ? list : [];
});
async function categoriesFor(text) {
  const ids = [...new Set((await predict(text)).map(p => p.category_id))];
  return (await Promise.all(ids.map(categoryOf))).filter(c => c?.sells);
}
export const searchCategories = async search => (norm(search).length < 3 ? [] : (await categoriesFor(search)).map(({ id, path }) => ({ id, path })));

const allAttributes = categoryId => cached(`attributes:${categoryId}`, async () => {
  const list = await sellerCall(`/categories/${categoryId}/attributes`);
  return Array.isArray(list) ? list : [];
});

// Estas o portal preenche sozinho; a marca tem campo próprio na tela.
const OURS = /^(BRAND|GTIN|EMPTY_GTIN_REASON|SELLER_SKU|ITEM_CONDITION|(SELLER_)?PACKAGE_.+)$/;
// A medida padrão de lá vem primeiro: é a que aparece escolhida (kg, e não g).
const unitsOf = a => (a.allowed_units || []).map(u => u.name).sort((x, y) => (y === a.default_unit) - (x === a.default_unit));

function toField(a) {
  const options = (a.values || []).map(v => ({ id: v.id, name: v.name }));
  const closed = ['list', 'boolean'].includes(a.value_type);
  return {
    id: a.id, name: a.name, type: !options.length ? 'text' : closed && a.tags?.multivalued ? 'choices' : 'choice', custom: !closed,
    units: a.value_type === 'number_unit' ? unitsOf(a) : [], options
  };
}

// As obrigatórias da categoria mais as que só valem para este produto (o Mercado Livre responde quais).
async function requiredAttributes(item, category, filled) {
  const all = await allAttributes(category.id);
  const extra = !all.some(a => a.tags?.conditional_required) ? [] : await sellerCall(`/categories/${category.id}/attributes/conditional`, {
    method: 'POST',
    body: { ...(await baseBody(item, { ...filled, category, price: priceOf(item), stock: 1 })), pictures: [], description: { plain_text: item.content?.description || '' } }
  }).then(r => (r?.required_attributes || []).map(a => a.id)).catch(() => []);
  return all.filter(a => !OURS.test(a.id) && !a.tags?.read_only && !a.tags?.fixed && (a.tags?.required || a.tags?.new_required || extra.includes(a.id))).map(toField);
}

// ---------------------------------------------------------------------------
// Tela "Colocar à venda no Mercado Livre"
// ---------------------------------------------------------------------------
const priceOf = item => (item.channels || []).find(c => c.id === 'mercadolivre')?.price ?? 0;
const nameFor = item => (item.mercadolivre?.name && item.mercadolivre.nameFrom === item.content?.title ? item.mercadolivre.name : shortName(item.content?.title || item.productSnapshot?.name, NAME_MAX));

// Linha do produto (o "modelo"): o nome sem a marca.
function modelOf(item) {
  const c = item.content || {};
  const words = String(c.title || '').split(/\s+/);
  const brand = new Set(norm(c.brand).split(' '));
  return words.filter(w => !brand.has(norm(w))).join(' ').slice(0, 60).trim();
}

const UNITS = { kg: 'kg', g: 'g', ml: 'ml', l: 'l' };
function guess(attribute, item, predicted) {
  const c = item.content || {};
  const label = norm(attribute.name);
  const saved = item.mercadolivre?.attributes?.find(a => a.id === attribute.id);
  if (saved) return { values: saved.values, unit: saved.unit || '' };
  const known = (c.specs || []).find(s => norm(s.label) === label)?.value || predicted.get(attribute.id) || (attribute.id === 'MODEL' ? modelOf(item) : '');
  if (attribute.units.length) {
    // Peso ou volume do produto: o mesmo que o anúncio já diz.
    const unit = attribute.units.find(u => norm(u) === UNITS[norm(c.measureUnit)]);
    if (unit && c.measureValue && /^(NET_WEIGHT|UNIT_WEIGHT|WEIGHT|NET_VOLUME|UNIT_VOLUME|VOLUME)$/.test(attribute.id)) return { values: [String(c.measureValue)], unit };
    const [, number, written] = String(known).match(/^\s*(\d+(?:[.,]\d+)?)\s*(\S+)\s*$/) || [];
    const same = attribute.units.find(u => norm(u) === norm(written));
    return same ? { values: [number.replace(',', '.')], unit: same } : { values: [], unit: '' };
  }
  if (!known) return { values: [], unit: '' };
  if (attribute.type === 'text') return { values: [known], unit: '' };
  const option = optionOf(attribute, known);
  return { values: option ? [String(option.id)] : attribute.custom ? [known] : [], unit: '' };
}

export async function listingForm(item, { categoryId, listingType } = {}) {
  const name = nameFor(item);
  const suggested = name ? await categoriesFor(name) : [];
  const category = (await categoryOf(categoryId || item.mercadolivre?.categoryId)) || suggested[0] || null;
  let attributes = [];
  let brandRequired = false;
  if (category) {
    const predicted = new Map(((await predict(name)).find(p => p.category_id === category.id)?.attributes || []).map(a => [a.id, a.value_name]));
    const fill = list => list.map(a => ({ ...a, ...guess(a, item, predicted) }));
    const brand = { name: item.content?.brand || '' };
    const first = fill((await allAttributes(category.id)).filter(a => !OURS.test(a.id) && (a.tags?.required || a.tags?.new_required)).map(toField)).filter(a => a.values.length);
    attributes = fill(await requiredAttributes(item, category, { name, brand, attributes: first }));
    brandRequired = needsBrand(await allAttributes(category.id));
  }
  const { heightCm = null, widthCm = null, lengthCm = null } = item.content || {};
  return {
    missing: missingText(item), name, nameMax: category?.nameMax || NAME_MAX,
    box: { weightKg: weightOf(item.content || {}) || null, heightCm, widthCm, lengthCm, estimated: item.agent?.dimsEstimated === true },
    category: category && { id: category.id, path: category.path }, suggested: suggested.slice(0, 5).map(({ id, path }) => ({ id, path })),
    brand: item.mercadolivre?.brand?.name || item.content?.brand || '', brandNames: [], brandRequired, attributes, tax: null,
    listingType: item.mercadolivre?.listingType || listingType || LISTING_TYPES[0][0], listingTypes: LISTING_TYPES
  };
}
const needsBrand = all => all.some(a => a.id === 'BRAND' && (a.tags?.required || a.tags?.new_required));

// Escolhas da pessoa (ou, com `auto`, as sugestões) conferidas contra as listas do Mercado Livre.
// `pick`: a IA escolhe as características que ficaram em branco (só no automático).
export async function readChoices(item, input = {}, { pick, listingType } = {}) {
  const text = missingText(item);
  if (text.length) throw badRequest(`Para vender no Mercado Livre falta preencher em “Texto e fotos do anúncio”: ${text.join(', ')}.`);
  const box = missingBox(item);
  if (box.length) throw badRequest(`Para vender no Mercado Livre falta: ${box.join(' e ')}. Abra o anúncio e toque em “Colocar à venda no Mercado Livre” para preencher.`);
  let given = input;
  if (input.auto === true) {
    const form = await listingForm(item, { listingType });
    if (!form.category) throw badRequest('O Mercado Livre não sugeriu uma categoria. Abra o anúncio e escolha a categoria.');
    await fillBlanks(item, form.attributes, pick);
    given = { name: form.name, categoryId: form.category.id, brand: form.brand, listingType: form.listingType, attributes: Object.fromEntries(form.attributes.map(a => [a.id, a])) };
  }
  const category = await categoryOf(given.categoryId);
  if (!category?.sells) throw badRequest('Escolha a categoria do produto no Mercado Livre.');
  const name = clean.text(given.name, { required: true, max: category.nameMax, label: 'Nome no Mercado Livre' });
  const brand = { name: clean.text(given.brand, { max: 120, label: 'Marca' }) };
  if (!brand.name && needsBrand(await allAttributes(category.id))) throw badRequest('Nesta categoria o Mercado Livre pede a marca. Abra o anúncio e toque em “Colocar à venda no Mercado Livre”.');
  const draft = Object.entries(given.attributes || {}).filter(([, a]) => [].concat(a?.values ?? []).some(Boolean));
  const known = (await allAttributes(category.id)).map(toField);
  const filled = draft.flatMap(([id, a]) => (known.some(k => k.id === id) ? [{ id, name: id, values: [].concat(a.values).map(String), unit: a.unit || '' }] : []));
  const attributes = readAttributes(await requiredAttributes(item, category, { name, brand, attributes: filled }), given.attributes, 'mercadolivre');
  const type = LISTING_TYPES.some(([id]) => id === given.listingType) ? given.listingType : LISTING_TYPES[0][0];
  return { name, nameFrom: item.content.title, categoryId: category.id, categoryPath: category.path, brand, attributes, listingType: type };
}

// ---------------------------------------------------------------------------
// Dados do anúncio
// ---------------------------------------------------------------------------
async function attributePayload(item, { brand, attributes, category }) {
  const all = await allAttributes(category.id);
  const has = id => all.some(a => a.id === id);
  const c = item.content || {};
  const out = attributes.map(a => {
    const field = toField(all.find(x => x.id === a.id));
    const options = a.values.map(v => optionOf(field, v));
    if (options.length === 1 && options[0]) return { id: a.id, value_id: String(options[0].id), value_name: options[0].name };
    // Mais de um valor: separados por vírgula, como a documentação pede.
    return { id: a.id, value_name: a.values.map((v, i) => options[i]?.name || `${v}${a.unit ? ` ${a.unit}` : ''}`).join(', ') };
  });
  if (brand.name && has('BRAND')) out.push({ id: 'BRAND', value_name: brand.name });
  const gtin = validGtin(barcodeOf(item));
  if (gtin && has('GTIN')) out.push({ id: 'GTIN', value_name: gtin });
  // Sem o código no sistema da loja: o motivo vai declarado, sem inventar número.
  const reasons = all.find(a => a.id === 'EMPTY_GTIN_REASON')?.values || [];
  const reason = reasons.find(r => String(r.id) === '17055161') || reasons.find(r => /outr/i.test(r.name)) || reasons[0];
  if (!gtin && reason) out.push({ id: 'EMPTY_GTIN_REASON', value_id: String(reason.id), value_name: reason.name });
  out.push({ id: 'SELLER_SKU', value_name: String(item.productSnapshot?.sku || item.productId).slice(0, 100) });
  // Caixa em cm e peso em gramas, números inteiros e sem a unidade.
  const up = n => String(Math.max(1, Math.ceil(Number(n) || 1)));
  const weight = weightOf(c);
  if (weight && c.heightCm && c.widthCm && c.lengthCm) {
    out.push({ id: 'SELLER_PACKAGE_HEIGHT', value_name: up(c.heightCm) }, { id: 'SELLER_PACKAGE_WIDTH', value_name: up(c.widthCm) },
      { id: 'SELLER_PACKAGE_LENGTH', value_name: up(c.lengthCm) }, { id: 'SELLER_PACKAGE_WEIGHT', value_name: up(weight * 1000) });
  }
  return out;
}

// Contas no modelo novo mandam o nome em `family_name` e o Mercado Livre monta o título; nas outras é `title`.
async function nameField() {
  const me = await cached(`me:${await linkedSellerId()}`, () => sellerCall('/users/me'), 3600_000);
  return me?.tags?.includes('user_product_seller') ? 'family_name' : 'title';
}

async function baseBody(item, choices) {
  return {
    [await nameField()]: choices.name, category_id: choices.category.id, price: choices.price, currency_id: 'BRL', available_quantity: choices.stock,
    buying_mode: 'buy_it_now', listing_type_id: choices.listingType || LISTING_TYPES[0][0], condition: 'new',
    attributes: await attributePayload(item, choices),
    // Frete grátis obrigatório (conforme o preço) o próprio Mercado Livre liga.
    shipping: { mode: 'me2', local_pick_up: false, free_shipping: false }
  };
}

const uploadPhotos = (refs, max) => Promise.all((refs || []).slice(0, max).map(async ref => ({ id: await uploadPicture(await squareJpeg(await photoBytes(ref))) })));

// Só texto puro: sem marcação nem figurinhas.
const plainText = (text, max) => String(text || '').replace(/[<>]/g, '').replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '').trim().slice(0, max);

// ---------------------------------------------------------------------------
// Motivos de recusa, em português
// ---------------------------------------------------------------------------
const REASONS = [
  [/price/, 'o preço está abaixo do mínimo desta categoria'],
  [/category_id/, 'a categoria não aceita este anúncio. Escolha outra'],
  [/seller\.package/, 'o peso ou as medidas da embalagem. Confira os números'],
  [/product_identifier|gtin/, 'o código de barras. Confira no sistema da loja'],
  [/seller\.not_authorized|brand/, 'esta marca só pode ser vendida por quem ela autoriza'],
  [/pictures/, 'as fotos. Elas precisam ter pelo menos 500 pontos de largura'],
  [/title|family_name/, 'o nome do anúncio. Tente um mais simples, sem símbolos'],
  [/shipping|me2/, 'o envio. Confira se o Mercado Envios está ligado na conta da loja'],
  [/listing_type/, 'o tipo de anúncio. Troque entre Clássico e Premium']
];
async function translated(error, categoryId) {
  if (!error.causes?.length) return error;
  const all = await allAttributes(categoryId).catch(() => []);
  const said = error.causes.map(({ code, message }) => {
    const named = [...message.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*\b/g)].map(([id]) => all.find(a => a.id === id)?.name).filter(Boolean);
    if (/attribute/.test(code) && !/package/.test(code) && named.length) return `falta ou está errado: ${[...new Set(named)].join(', ')}`;
    return REASONS.find(([pattern]) => pattern.test(code))?.[1] || message;
  });
  error.message = `O Mercado Livre não aceitou: ${[...new Set(said)].join('; ')}.`.replace(/\.\.$/, '.');
  return error;
}

// ---------------------------------------------------------------------------
// Criar e atualizar
// ---------------------------------------------------------------------------
const DEAD = ['closed', 'deleted'];
const bodyOf = answer => (Array.isArray(answer) ? answer : []).filter(a => a.status_code === 200 && a.body).map(a => a.body);

// Anúncio desta loja com o mesmo código, que o portal ainda não conhece (feito à mão lá). `known`: os do portal.
async function twinOf(item, known) {
  const sku = String(item.productSnapshot?.sku || '');
  if (!sku) return null;
  const { results = [] } = (await sellerCall(id => `/users/${id}/items/search`, { query: { seller_sku: sku } })) || {};
  const ids = results.filter(id => !known.includes(String(id))).slice(0, 20);
  if (!ids.length) return null;
  const found = bodyOf(await sellerCall('/items/bulk', { query: { ids: ids.join(','), attributes: 'body.id,body.status' } }));
  return found.find(i => !DEAD.includes(i.status))?.id || null;
}

export async function createItem(item, choices, { price, stock, known = [] }) {
  if (!(stock > 0)) throw badRequest('O Mercado Livre não aceita anúncio novo sem estoque. Quando o produto chegar, tente de novo.');
  const twin = await twinOf(item, known);
  if (twin) throw badRequest(`Esta loja já tem um anúncio com este código no Mercado Livre (${twin}). Para o portal cuidar dele, toque em “Já anunciei” e coloque esse número.`);
  const category = await categoryOf(choices.categoryId);
  const body = await baseBody(item, { ...choices, category, price, stock });
  body.pictures = await uploadPhotos(item.content.imageRefs, category.photosMax); // por último: é a parte demorada
  const created = await sellerCall('/items', { method: 'POST', body, timeoutMs: 60_000 }).catch(async error => {
    // Sem resposta: mandar de novo sem olhar criaria dois anúncios iguais.
    if (error.uncertain) throw badRequest('O Mercado Livre não respondeu a tempo, e o anúncio pode ter sido criado. Olhe em “Anúncios” no painel de lá: se ele estiver, toque em “Já anunciei” e cole o link. Se não estiver, mande de novo.');
    throw await translated(error, category.id);
  });
  if (!created?.id) throw badRequest('O Mercado Livre não devolveu o número do anúncio. Confira no painel de lá antes de tentar de novo.');
  return String(created.id);
}

// A descrição vai separada, depois de criar. Se ela falhar, o anúncio continua no ar e a pessoa é avisada.
export async function sendDescription(item, choices, itemId) {
  const plain_text = plainText(item.content.description, (await categoryOf(choices.categoryId))?.textMax || 50_000);
  const path = `/items/${encodeURIComponent(itemId)}/description`;
  try {
    await sellerCall(path, { method: 'PUT', query: { api_version: 2 }, body: { plain_text } });
  } catch (error) {
    if (error.offline || error.code === 'link_expired') throw error;
    await sellerCall(path, { method: 'POST', body: { plain_text } }); // ainda não tinha descrição
  }
}

// Nome, texto, fotos, medidas… (preço, estoque e pausa ficam com mercadolivre-sync.js).
export async function updateItem(item, choices, itemId) {
  const path = `/items/${encodeURIComponent(itemId)}`;
  const [category, now] = await Promise.all([categoryOf(choices.categoryId), inspectItem(itemId)]);
  if (!category) throw badRequest('Escolha a categoria do produto no Mercado Livre.');
  const field = await nameField();
  const rename = now[field] !== choices.name;
  const move = now.categoryId !== choices.categoryId;
  // Depois da primeira venda, nome e categoria ficam presos lá.
  if (move && now.sold) throw badRequest('Este anúncio já vendeu, e o Mercado Livre não deixa mais trocar a categoria dele.');
  const pictures = await uploadPhotos(item.content.imageRefs, category.photosMax);
  try {
    await sellerCall(path, {
      method: 'PUT', timeoutMs: 60_000,
      body: { ...(rename && !now.sold ? { [field]: choices.name } : {}), ...(move ? { category_id: choices.categoryId } : {}), pictures, attributes: await attributePayload(item, { ...choices, category }) }
    });
    if (choices.listingType && now.listingType !== choices.listingType) await sellerCall(`${path}/listing_type`, { method: 'POST', body: { id: choices.listingType } });
    await sendDescription(item, choices, itemId);
  } catch (error) {
    throw await translated(error, category.id);
  }
}

// Depois de "Corrigir anúncio" e aprovar de novo: mesmas escolhas, com o texto e as fotos novos.
export const savedChoices = item => ({ ...item.mercadolivre, name: nameFor(item), nameFrom: item.content?.title });

// Anúncio que já existe lá: { exists, mine, hasVariations… }.
export async function inspectItem(itemId) {
  const [found, sellerId] = await Promise.all([
    sellerCall(`/items/${encodeURIComponent(itemId)}`).catch(error => { if (error.code === 'http_404') return null; throw error; }),
    linkedSellerId()
  ]);
  return {
    exists: !!found && !DEAD.includes(found.status), mine: found?.seller_id === sellerId, hasVariations: !!found?.variations?.length,
    title: found?.title, family_name: found?.family_name, categoryId: found?.category_id, listingType: found?.listing_type_id, sold: Number(found?.sold_quantity) > 0, url: found?.permalink || ''
  };
}

export async function itemUrl(itemId) {
  const { url } = await inspectItem(itemId).catch(() => ({}));
  return url || `https://produto.mercadolivre.com.br/${String(itemId).replace(/^MLB/, 'MLB-')}`;
}

// Número do anúncio a partir do link colado ou digitado. O número da página de catálogo (/p/MLB…) é do
// produto, não do anúncio: só serve se o link também trouxer o do anúncio (wid= ou item_id).
export function parseItemRef(url, externalId) {
  let link = String(url || '');
  try { link = decodeURIComponent(link); } catch { /* link torto: usa como veio */ }
  const match = link.match(/(?:wid=|item_id[:=]|produto\.mercadolivre\.com\.br\/)MLB-?(\d{6,})/i) || String(externalId || '').trim().match(/^(?:MLB-?)?(\d{6,20})$/i);
  return match ? { itemId: `MLB${match[1]}` } : null;
}
