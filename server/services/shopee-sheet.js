// Shopee pela planilha "Adicionar em massa" (enquanto a loja não está ligada em Conexões).
// Todo anúncio marcado para a Shopee entra sozinho nesta lista; a pessoa baixa a planilha pronta, sobe
// no painel da Shopee e confirma aqui. O portal guarda em listings.shopee: sheetAt, sheetBy e
// sheetPrice (o que foi na última planilha) e, depois de confirmado, viaSheet.
import crypto from 'node:crypto';
import { getStore, C } from '../store/index.js';
import { audit } from '../audit.js';
import { badRequest, forbidden, notFound } from '../http.js';
import { config } from '../config.js';
import { getWorkflow } from './settings.js';
import { linkedShopId } from '../integrations/shopee.js';
import { buildSheet, MAX_ROWS } from '../integrations/shopee-sheet.js';
import { missingText, missingBox, shortName, weightOf, barcodeOf, ownPhoto, photoBytes, squareJpeg } from './shopee-listing.js';
import { wantedFor } from './shopee-sync.js';
import { requirePreparer, loadForListing, saveBox, settleStage } from './queue.js';
import { invalidateProductCache } from './products.js';
import { withDeferredCatalog } from './catalog.js';
import { canApprove, isPreparer, todayInSaoPaulo } from '../../public/shared/domain.js';

const APPROVED = ['approved', 'published'];
const DESCRIPTION_MAX = 5000;
const now = () => new Date().toISOString();
const nameOf = item => item.content?.title || item.productSnapshot?.name || 'Produto';

// Marcado para a Shopee e ainda fora dela.
export const waitsForSheet = item => ['selected', 'preparing', 'review', ...APPROVED].includes(item.stage)
  && (item.channels || []).some(c => c.id === 'shopee') && item.listings?.shopee?.status !== 'done';

// O que impede o anúncio aprovado de ir na planilha (fora peso e medidas, que se preenchem na tela).
function problems(item, { price, stock }) {
  const list = missingText(item).map(what => `falta ${what}`);
  const photos = item.content?.imageRefs || [];
  if (photos.length && !photos.some(ownPhoto)) list.push('as fotos não abrem: envie de novo');
  if (item.content?.description && item.content.description.trim().length < 10) list.push('a descrição está curta demais');
  if (!(price >= 1 && price <= 100000)) list.push('o preço precisa ser de R$ 1,00 a R$ 100.000,00');
  if (!(stock > 0)) list.push('sem estoque no sistema da loja');
  return list;
}

// Não impede de baixar, mas a Shopee pode recusar ou cobrar a mais: a tela avisa e deixa desmarcado.
// Limite da Agência Shopee (help.shopee.com.br, artigo 198296, lido em 16/12/2026).
const PARCEL = { kg: 30, side: 120, sum: 200 };
// Remédio de animal e veneno: a Shopee proíbe ou pede autorização. Só pelo nome, então é aviso, não regra.
export const REGULATED = /vermifug|anti ?-?pulga|carrapat|bernicid|bicheira|antibiotic|injetave|vacina|ivermectin|doramectin|medicament|herbicid|inseticid|formicid|raticid|fungicid|acaricid|cupinicid|glifosat|agrotoxic|veneno/;
export const plain = text => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const coverOf = item => (item.content?.imageRefs || []).find(ownPhoto);

export function alertsOf(item, covers = new Map()) {
  const c = item.content || {};
  const list = [];
  const weight = weightOf(c);
  const sides = [c.heightCm, c.widthCm, c.lengthCm].map(Number);
  if (weight > PARCEL.kg) list.push(`Mais de ${PARCEL.kg} kg: a Agência Shopee não aceita`);
  if (Math.max(...sides) > PARCEL.side || sides.reduce((a, b) => a + b, 0) > PARCEL.sum) list.push(`Caixa grande: a Agência Shopee aceita até ${PARCEL.side} cm de lado e ${PARCEL.sum} cm na soma`);
  if (REGULATED.test(plain(`${c.title} ${item.productSnapshot?.name}`))) list.push('Remédio ou veneno? A Shopee pode recusar');
  if (covers.get(coverOf(item)) > 1) list.push('Primeira foto repetida em outro produto: troque');
  return list;
}

async function readItems(ids = null) {
  const store = getStore();
  const wanted = ids && new Set(ids);
  const all = await store.list(C.queue);
  const covers = new Map(); // primeira foto -> quantos anúncios da Shopee usam
  for (const i of all) {
    const cover = !['archived', 'blocked'].includes(i.stage) && (i.channels || []).some(c => c.id === 'shopee') && coverOf(i);
    if (cover) covers.set(cover, (covers.get(cover) || 0) + 1);
  }
  const items = all.filter(i => waitsForSheet(i) && (!wanted || wanted.has(i.id)));
  const products = await Promise.all(items.map(i => (APPROVED.includes(i.stage) ? store.get(C.products, i.productId) : null)));
  return items.map((item, k) => {
    const { price, stock } = wantedFor(item, products[k]);
    const sheet = item.listings?.shopee || {};
    let group = 'ready';
    let reasons = [];
    if (!APPROVED.includes(item.stage)) group = 'preparing';
    else if ((reasons = problems(item, { price, stock })).length) group = 'fix';
    else if (missingBox(item).length || item.agent?.dimsEstimated) group = 'box'; // estimado pela IA: alguém confere antes
    else if (sheet.sheetAt) group = 'sent';
    return { item, price, stock, group, reasons, sheet, alerts: ['ready', 'sent'].includes(group) ? alertsOf(item, covers) : [] };
  });
}

// Tela "Planilha da Shopee".
export async function sheetScreen(user) {
  const workflow = await getWorkflow();
  const prepares = isPreparer(user, workflow);
  if (!prepares && !canApprove(user)) throw forbidden('A planilha da Shopee é para quem coloca os anúncios à venda.');
  const [entries, linked] = await Promise.all([readItems(), linkedShopId()]);
  return {
    linked: !!linked, canUse: prepares,
    items: entries.map(({ item, price, stock, group, reasons, sheet, alerts }) => {
      const c = item.content || {};
      return {
        id: item.id, name: nameOf(item), sku: item.productSnapshot?.sku || '', photo: c.imageRefs?.[0] || '', photos: (c.imageRefs || []).filter(ownPhoto).length, stage: item.stage, group, reasons, alerts, price, stock,
        box: { weightKg: weightOf(c) || null, heightCm: c.heightCm ?? null, widthCm: c.widthCm ?? null, lengthCm: c.lengthCm ?? null },
        boxEstimated: item.agent?.dimsEstimated === true,
        sheetAt: sheet.sheetAt || null, priceChanged: group === 'sent' && sheet.sheetPrice !== price
      };
    }).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))
  };
}

// Código de barras só quando é de verdade: a Shopee recusa a linha com número errado, e os que começam
// com 2 são etiquetas internas da loja.
export function validGtin(code) {
  if (!code || (code.length === 13 && code[0] === '2')) return '';
  const digits = [...code].map(Number);
  const check = digits.pop();
  const sum = digits.reverse().reduce((total, n, i) => total + n * (i % 2 ? 1 : 3), 0);
  return (10 - (sum % 10)) % 10 === check ? code : '';
}

// A foto sai em JPG por um endereço público do portal (a Shopee não aceita WebP e busca pelo link).
const photoKey = ref => crypto.createHash('sha256').update(ref).digest('hex').slice(0, 20);
const photoUrl = (base, item, ref) => `${base}/api/shopee/fotos/${encodeURIComponent(item.id)}/${photoKey(ref)}.jpg`;

export async function sheetPhoto(id, key) {
  const item = await getStore().get(C.queue, id);
  const ref = item && APPROVED.includes(item.stage) && (item.channels || []).some(c => c.id === 'shopee')
    ? (item.content?.imageRefs || []).find(r => photoKey(r) === key) : null;
  if (!ref) throw notFound('Foto não encontrada.');
  return { __bytes: await squareJpeg(await photoBytes(ref)), type: 'image/jpeg', cache: 'public, max-age=86400, s-maxage=2592000' };
}

function cutDescription(text) {
  const clean = String(text).trim();
  if (clean.length <= DESCRIPTION_MAX) return clean;
  const end = Math.max(clean.lastIndexOf('\n', DESCRIPTION_MAX), clean.lastIndexOf('. ', DESCRIPTION_MAX) + 1);
  return clean.slice(0, end > DESCRIPTION_MAX / 2 ? end : DESCRIPTION_MAX).trim();
}

function rowOf({ item, price, stock }, base) {
  const c = item.content;
  const up = n => Math.max(1, Math.ceil(Number(n)));
  return {
    name: shortName(c.title), description: cutDescription(c.description), sku: String(item.productSnapshot?.sku || item.productId).slice(0, 100),
    price, stock, gtin: validGtin(barcodeOf(item)), weight: weightOf(c), length: up(c.lengthCm), width: up(c.widthCm), height: up(c.heightCm),
    photos: c.imageRefs.filter(ownPhoto).map(ref => photoUrl(base, item, ref))
  };
}

const readIds = value => {
  const ids = [...new Set((Array.isArray(value) ? value : []).map(String))];
  if (!ids.length) throw badRequest('Marque pelo menos um produto.');
  if (ids.length > MAX_ROWS) throw badRequest(`Baixe no máximo ${MAX_ROWS} produtos de cada vez.`);
  return ids;
};

// Monta a planilha dos marcados e anota que foram. `origin`: endereço do portal, para os links das fotos.
export async function downloadSheet(user, input, { origin }) {
  await requirePreparer(user, 'coloca à venda');
  const entries = await readItems(readIds(input.ids));
  const ready = entries.filter(e => ['ready', 'sent'].includes(e.group));
  if (!ready.length) throw badRequest('Nenhum dos marcados está pronto para a planilha. Atualize a página e confira.');
  const file = buildSheet(ready.map(e => rowOf(e, config.store.portalPublicUrl || origin)));
  const store = getStore();
  const sheetAt = now();
  await Promise.all(ready.map(e => store.merge(C.queue, e.item.id, { listings: { shopee: { sheetAt, sheetBy: user.name, sheetPrice: e.price } } })));
  await audit(user, { action: 'shopee.sheet', entity: 'queue', summary: `Baixou a planilha da Shopee com ${ready.length} produto(s)` });
  return { filename: `shopee-${todayInSaoPaulo()}-${ready.length}-produtos.xlsx`, data: file.toString('base64'), count: ready.length, left: input.ids.length - ready.length };
}

// "Já subi na Shopee": os marcados passam a "à venda" lá (à mão: sem link, o preço não muda sozinho).
export async function confirmSheet(user, input) {
  await requirePreparer(user, 'coloca à venda');
  const ids = readIds(input.ids);
  const results = [];
  await withDeferredCatalog(async () => {
    for (const id of ids) {
      try {
        const { store, item, channel } = await loadForListing(user, id, 'shopee');
        const before = item.listings?.shopee || {};
        if (before.status === 'done') continue;
        if (!before.sheetAt) throw badRequest('ainda não foi em nenhuma planilha');
        const listing = {
          status: 'done', manual: true, viaSheet: true, by: user.name, publishedAt: now(), url: '', externalId: '',
          sheetAt: before.sheetAt, ...(before.sheetPrice !== channel.price ? { needsUpdate: true } : {}) // o preço mudou depois da planilha
        };
        const saved = await store.update(C.queue, id, { listings: { ...item.listings, shopee: listing }, updatedAt: now(), updatedBy: user.id });
        await settleStage(store, saved, user, { silent: true });
        results.push({ id, ok: true, name: nameOf(item) });
      } catch (error) {
        results.push({ id, ok: false, error: error.message });
      }
    }
  });
  invalidateProductCache();
  const done = results.filter(r => r.ok);
  if (done.length) await audit(user, { action: 'shopee.sheet_done', entity: 'queue', summary: `Confirmou ${done.length} produto(s) à venda na Shopee pela planilha` });
  return { results };
}

// Peso e medidas preenchidos na própria tela, vários de uma vez.
export async function saveSheetBoxes(user, input) {
  await requirePreparer(user, 'coloca à venda');
  const rows = Array.isArray(input.items) ? input.items.slice(0, 200) : [];
  if (!rows.length) throw badRequest('Preencha o peso e as medidas de pelo menos um produto.');
  const results = [];
  await withDeferredCatalog(async () => {
    const saveRow = async row => {
      const id = String(row?.id ?? '');
      let name = 'Produto';
      try {
        const { store, item } = await loadForListing(user, id, 'shopee');
        name = nameOf(item);
        const saved = await saveBox(store, user, item, row.box);
        return { id, name, ok: true, missing: missingBox(saved) };
      } catch (error) {
        return { id, name, ok: false, error: error.message };
      }
    };
    // Cada anúncio é um registro separado: de 10 em 10 ao mesmo tempo, para não fazer a pessoa esperar.
    const unique = [...new Map(rows.map(r => [String(r?.id ?? ''), r])).values()];
    for (let at = 0; at < unique.length; at += 10) results.push(...await Promise.all(unique.slice(at, at + 10).map(saveRow)));
  });
  return { results };
}
