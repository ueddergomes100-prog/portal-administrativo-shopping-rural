// Shopee de ponta a ponta contra uma Shopee de mentira (tests/helpers/fake-shopee.js): ligar a loja,
// colocar à venda, preço e estoque automáticos, pausa, anúncio feito à mão, falhas e pedidos.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createFakeShopee, fakeOrder, PARTNER_ID, PARTNER_KEY, SHOP_ID } from './helpers/fake-shopee.js';

const fake = createFakeShopee();
const base = await fake.listen();
process.env.DATA_BACKEND = 'local';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-shopee-'));
process.env.UNIPLUS_API_URL = '';
process.env.ANTHROPIC_API_KEY = '';
process.env.SHOPEE_PARTNER_ID = String(PARTNER_ID);
process.env.SHOPEE_PARTNER_KEY = PARTNER_KEY;
process.env.SHOPEE_API_URL = base;
process.env.SHOPEE_AUTH_URL = `${base}/auth`;
process.env.PORTAL_PUBLIC_URL = 'https://portal.exemplo.com';

const { config } = await import('../server/config.js');
config.shopee.raceWaitMs = 5;
const { getStore, C } = await import('../server/store/index.js');
const shopee = await import('../server/integrations/shopee.js');
const { startLink, finishLink, unlink } = await import('../server/services/shopee-link.js');
const { pushPending, touchShopeeProducts, reconcile, entryOf } = await import('../server/services/shopee-sync.js');
const { syncOrders } = await import('../server/services/shopee-orders.js');
const { parseItemRef } = await import('../server/services/shopee-listing.js');
const { squareJpeg } = await import('../server/services/market-content.js');
const { listIntegrations } = await import('../server/services/integrations.js');
const { listOrders } = await import('../server/services/orders.js');
const { moveOrder } = await import('../server/services/store.js');
const { setPushSender, savePushToken } = await import('../server/services/push.js');
const queue = await import('../server/services/queue.js');

// As fotos do portal ficam no Blob da Vercel: aqui, uma imagem feita na hora.
const photo = await sharp({ create: { width: 400, height: 200, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 1 } } }).webp().toBuffer();
const realFetch = globalThis.fetch;
globalThis.fetch = (url, options) => (String(url).includes('blob.vercel-storage.com') ? Promise.resolve(new Response(photo)) : realFetch(url, options));
let outbox = [];
setPushSender(async (tokens, data) => { outbox.push(data); return tokens.map(() => null); });
after(() => fake.close());

const owner = { id: 'dono', name: 'Fellipe', role: 'owner', active: true };
const site = { id: 'vendas', name: 'Uedder', role: 'site', active: true };
const marketing = { id: 'mkt', name: 'Ana', role: 'marketing', active: true };
const store = getStore();
const remote = item => fake.state.items.get(String(item.listings.shopee.externalId));
const shopeeItem = id => queue.getQueueItem(site, id);
const content = {
  title: 'Ração Golden para cães adultos 15 kg', description: 'Ração completa para cães adultos de porte médio, sabor carne.',
  imageRefs: ['a', 'b'].map(n => `https://lev5qdloyafsv6fg.public.blob.vercel-storage.com/produtos/racao-${n}.webp`),
  brand: 'Quatree', measureValue: 15, measureUnit: 'kg', heightCm: 12.4, widthCm: 40, lengthCm: 60, specs: [{ label: 'Sabor', value: 'Carne' }]
};

// Anúncio já aprovado, só para a Shopee. factor: vendido em saco de N kg.
async function approved(id, { price = 150, stock = 300, factor = 15, extra = {} } = {}) {
  await store.set(C.products, id, { id, sku: id, name: `RACAO ${id}`, unit: 'KG', basePrice: 10, stock, packages: [{ id: `SC-${id}`, unit: 'SC', description: 'SACO 15 KG', factor: 15, price: 150, stock: 20 }] });
  const item = await queue.selectProduct(owner, { productId: id, channels: [{ id: 'shopee', price }] });
  await store.update(C.queue, item.id, { stage: 'approved', sellAs: factor === 1 ? null : { factor, description: 'SACO 15 KG', barcode: '7891234567895' }, content: { ...item.content, ...content, ...extra } });
  return item.id;
}

test('sem a loja ligada, nada muda: continua à mão', async () => {
  for (const u of [owner, site]) { await store.set(C.users, u.id, u); await savePushToken(u, { token: `t-${u.id}`, device: 'Android' }); }
  const id = await approved('solto');
  assert.equal((await shopeeItem(id)).can.shopee, false);
  await assert.rejects(queue.publishToMarket(site, 'shopee', id, { auto: true }), /ainda não está ligada/);
  const saved = await queue.recordListing(site, id, 'shopee', { url: 'https://shopee.com.br/racao-i.778899.123456' });
  assert.equal(saved.listings.shopee.auto, undefined);
  assert.equal((await listIntegrations()).find(i => i.id === 'shopee').status, 'awaiting_auth');
});

test('ligar a loja: só quem pode, só com o pedido certo, e a chave nunca aparece', async () => {
  await assert.rejects(startLink(marketing), /dono, o gerente/);
  const { url } = await startLink(site);
  const link = new URL(url);
  assert.equal(link.searchParams.get('redirect_uri'), 'https://portal.exemplo.com/conexao-shopee');
  const state = link.searchParams.get('state');
  await assert.rejects(finishLink(site, { code: 'codigo-bom', shopId: SHOP_ID, state: 'a'.repeat(48) }), /não vale mais/);
  await assert.rejects(finishLink(owner, { code: 'codigo-bom', shopId: SHOP_ID, state }), /não vale mais/, 'pedido de outra pessoa');
  assert.deepEqual(await finishLink(site, { code: 'codigo-bom', shopId: String(SHOP_ID), state }), { shopName: 'Shopping Rural' });
  await assert.rejects(finishLink(site, { code: 'codigo-bom', shopId: SHOP_ID, state }), /não vale mais/, 'o mesmo retorno duas vezes');
  const saved = JSON.stringify(await store.get(C.secrets, 'shopee'));
  assert.ok(!saved.includes('acesso-') && !saved.includes('renova-'), 'tokens guardados cifrados');
  const card = (await listIntegrations()).find(i => i.id === 'shopee');
  assert.equal(card.status, 'connected');
  assert.equal(card.linked, true);
  assert.ok(!JSON.stringify(card).includes(PARTNER_KEY));
});

let first;
test('tela de conferência: categoria, marca e sabor já vêm preenchidos', async () => {
  first = await approved('a');
  const form = await queue.marketForm(site, 'shopee', first);
  assert.equal(form.category.path, 'Animais Domésticos › Comida para Animais › Ração para Cachorros');
  assert.equal(form.brand, 'Quatree', 'marca da segunda página da lista');
  assert.deepEqual(form.attributes.map(a => [a.name, a.values]), [['Sabor', ['1']]], 'só o que a Shopee obriga');
  assert.equal(form.stock, 20, '300 kg em sacos de 15');
  assert.deepEqual(form.missing, []);
});

test('colocar à venda: cria o anúncio completo, com as fotos em JPG quadrado', async () => {
  const saved = await queue.publishToMarket(site, 'shopee', first, { auto: true });
  const sent = remote(saved);
  assert.equal(saved.stage, 'published');
  assert.equal(saved.listings.shopee.url, `https://shopee.com.br/product/${SHOP_ID}/${sent.item_id}`);
  assert.deepEqual([sent.price, sent.stock, sent.weight, sent.gtin_code, sent.condition], [150, 20, 15, '7891234567895', 'NEW']);
  assert.deepEqual(sent.dimension, { package_length: 60, package_width: 40, package_height: 13 });
  assert.deepEqual(sent.logistic_info, [{ logistic_id: 90, enabled: true }], 'só o envio ligado que aceita 15 kg');
  assert.deepEqual(sent.attribute_list, [{ attribute_id: 500, attribute_value_list: [{ value_id: 1 }] }]);
  assert.equal(sent.brand.brand_id, 72);
  assert.equal(sent.image.image_id_list.length, 2);
  const meta = await sharp(await squareJpeg(photo)).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', 1200, 1200]);
  await assert.rejects(queue.publishToMarket(site, 'shopee', first, { auto: true }), /já está à venda/);
  assert.equal(fake.count('/api/v2/product/add_item'), 1);
});

test('o estoque do UniPlus e o preço do portal chegam na Shopee sozinhos', async () => {
  const product = await store.update(C.products, 'a', { stock: 44 });
  await touchShopeeProducts([product]);
  await pushPending();
  assert.equal(remote(await shopeeItem(first)).stock, 2, '44 kg = 2 sacos');
  await queue.updatePricing(owner, first, { channels: [{ id: 'shopee', price: 160 }] });
  await pushPending();
  const item = await shopeeItem(first);
  assert.equal(remote(item).price, 160);
  assert.ok(!item.listings.shopee.needsUpdate, 'ninguém precisa atualizar à mão');
  const before = fake.state.calls.length;
  await touchShopeeProducts([product]);
  await pushPending();
  assert.equal(fake.state.calls.length, before, 'sem mudança, nenhuma chamada');
  await touchShopeeProducts([{ id: 'a', missingFromUniplus: true }]);
  await pushPending();
  assert.equal(remote(item).stock, 0, 'sumiu do UniPlus: para de vender');
  await reconcile();
  assert.equal(remote(item).stock, 2, 'a conferência refaz a partir dos produtos');
});

test('a Shopee recusou: avisa no anúncio e tenta de novo até dar certo', async () => {
  fake.state.fail['/api/v2/product/update_stock'] = () => ({ error: 'error_busy', message: 'too many' });
  await touchShopeeProducts([{ id: 'a', stock: 150 }]);
  await pushPending();
  assert.match((await shopeeItem(first)).listings.shopee.syncError, /too many/);
  const tries = fake.count('/api/v2/product/update_stock');
  await pushPending();
  assert.equal(fake.count('/api/v2/product/update_stock'), tries, 'espera 5 minutos antes de insistir');
  delete fake.state.fail['/api/v2/product/update_stock'];
  await pushPending({ retryNow: true });
  const item = await shopeeItem(first);
  assert.equal(item.listings.shopee.syncError, '');
  assert.equal(remote(item).stock, 10);
});

test('tirar da Shopee pausa lá; colocar de novo reaproveita o mesmo anúncio', async () => {
  const before = await shopeeItem(first);
  const removed = await queue.removeListing(site, first, 'shopee');
  assert.equal(removed.warning, undefined);
  assert.equal(removed.listings.shopee.status, 'idle');
  assert.equal(remote(before).item_status, 'UNLIST');
  const again = await queue.publishToMarket(site, 'shopee', first, { auto: true });
  assert.equal(again.listings.shopee.externalId, before.listings.shopee.externalId);
  assert.equal(remote(again).item_status, 'NORMAL');
  assert.equal(fake.count('/api/v2/product/add_item'), 1);
});

test('guardar o produto no portal pausa na Shopee também', async () => {
  const id = await approved('pausa');
  const live = await queue.publishToMarket(site, 'shopee', id, { auto: true });
  await queue.transitionQueue(owner, id, { to: 'archived', note: 'Saiu de linha' });
  await pushPending();
  assert.equal(remote(live).item_status, 'UNLIST');
  assert.equal((await shopeeItem(id)).listings.shopee.status, 'idle');
});

test('dados faltando e escolhas erradas: explica, sem mandar nada', async () => {
  const id = await approved('falta', { extra: { heightCm: null, specs: [] } });
  const before = fake.count('/api/v2/product/add_item');
  await assert.rejects(queue.publishToMarket(site, 'shopee', id, { auto: true }), /medidas da embalagem/);
  assert.equal((await queue.marketForm(site, 'shopee', id)).box.heightCm, null);
  await assert.rejects(queue.publishToMarket(site, 'shopee', id, { box: { weightKg: 15, heightCm: -1, widthCm: 40, lengthCm: 60 } }), /Altura/);
  await assert.rejects(queue.publishToMarket(site, 'shopee', id, { box: { weightKg: '15', heightCm: '10', widthCm: '40', lengthCm: '60' } }), /Nome na Shopee/);
  const { content: c } = await shopeeItem(id);
  assert.deepEqual([c.heightCm, c.weightKg ?? null, c.title], [10, null, content.title], 'medidas guardadas, o resto igual');
  await assert.rejects(queue.publishToMarket(site, 'shopee', id, { auto: true }), /também pede: Sabor/);
  const good = { name: 'Ração', categoryId: 100, brand: '', attributes: { 500: { values: ['2'] } } };
  await assert.rejects(queue.publishToMarket(site, 'shopee', id, { ...good, brand: 'Inventada' }), /não está na lista/);
  await assert.rejects(queue.publishToMarket(site, 'shopee', id, { ...good, attributes: { 500: { values: ['Peixe'] } } }), /opção da lista/);
  await assert.rejects(queue.publishToMarket(site, 'shopee', id, { ...good, categoryId: 10 }), /Escolha a categoria/);
  await assert.rejects(queue.publishToMarket(site, 'shopee', id, { ...good, tax: { ncm: '123' } }), /NCM/);
  assert.equal(fake.count('/api/v2/product/add_item'), before);
  const saved = await queue.publishToMarket(site, 'shopee', id, { ...good, tax: { ncm: '2309.10.00', same_state_cfop: '5102', origin: '0' } });
  assert.deepEqual(remote(saved).tax_info, { ncm: '23091000', same_state_cfop: '5102', origin: '0' });
  assert.equal(remote(saved).brand.original_brand_name, 'NoBrand');
  const next = await queue.marketForm(site, 'shopee', await approved('seguinte'));
  assert.deepEqual(next.tax, { same_state_cfop: '5102', origin: '0' }, 'CFOP lembrado; NCM é de cada produto');
});

test('publicar sozinho: mandado vender e aprovado vai para a Shopee sem ninguém tocar', async () => {
  const { updateWorkflow } = await import('../server/services/settings.js');
  await updateWorkflow(owner, { autopilot: true });
  const autoPublish = { id: owner.id, name: owner.name, at: '2026-12-30' };
  const count = () => fake.state.items.size;
  const before = count();
  const good = await approved('sozinho');
  await store.update(C.queue, good, { autoPublish });
  assert.equal((await queue.publishAutoOnMarkets(good)).stage, 'published');
  assert.equal(count(), before + 1);
  assert.equal(await queue.publishAutoOnMarkets(good), null, 'segunda rodada não repete');
  // Sem estoque, já baixado na planilha ou não mandado pelo dono: não cria nada.
  const empty = await approved('sozinho-vazio', { stock: 0 });
  await store.update(C.queue, empty, { autoPublish });
  assert.match((await queue.publishAutoOnMarkets(empty)).listings.shopee.contentError, /Sem estoque/);
  assert.equal(await queue.publishAutoOnMarkets(empty), null, 'espera alguém ver o motivo');
  const sheet = await approved('sozinho-planilha');
  await store.update(C.queue, sheet, { autoPublish, listings: { shopee: { status: 'idle', sheetAt: '2026-12-16' } } });
  assert.equal(await queue.publishAutoOnMarkets(sheet), null);
  assert.equal(await queue.publishAutoOnMarkets(await approved('sozinho-sem-dono')), null);
  assert.equal(count(), before + 1);
  await updateWorkflow(owner, { autopilot: false });
});

test('dois toques no botão criam um anúncio só', async () => {
  const id = await approved('duplo');
  const before = fake.count('/api/v2/product/add_item');
  const results = await Promise.allSettled([queue.publishToMarket(site, 'shopee', id, { auto: true }), queue.publishToMarket(site, 'shopee', id, { auto: true })]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(fake.count('/api/v2/product/add_item'), before + 1);
});

test('a Shopee não respondeu na criação: manda olhar no painel antes de repetir', async () => {
  const id = await approved('incerto');
  fake.state.fail['/api/v2/product/add_item'] = () => 'hang';
  await assert.rejects(queue.publishToMarket(site, 'shopee', id, { auto: true }), /pode ter sido criado/);
  delete fake.state.fail['/api/v2/product/add_item'];
  assert.notEqual((await shopeeItem(id)).listings.shopee?.status, 'done');
  await queue.publishToMarket(site, 'shopee', id, { auto: true }); // conferiu lá: pode mandar de novo
});

test('anúncio feito à mão: com o link, o portal passa a cuidar; com variações, continua à mão', async () => {
  fake.state.items.set('9000001', { item_id: 9000001, item_status: 'NORMAL', has_model: false, price: 99, stock: 1 });
  fake.state.items.set('9000002', { item_id: 9000002, item_status: 'NORMAL', has_model: true, price: 99, stock: 1 });
  const id = await approved('mao');
  await assert.rejects(queue.recordListing(site, id, 'shopee', { url: 'https://shopee.com.br/racao-i.111.9000001' }), /outra loja/);
  await assert.rejects(queue.recordListing(site, id, 'shopee', { externalId: '9999999' }), /Não achei/);
  const saved = await queue.recordListing(site, id, 'shopee', { url: `https://shopee.com.br/racao-i.${SHOP_ID}.9000001` });
  await pushPending();
  assert.equal(saved.listings.shopee.auto, true);
  assert.deepEqual([remote(saved).price, remote(saved).stock], [150, 20]);
  const other = await queue.recordListing(site, await approved('mao2'), 'shopee', { externalId: '9000002' });
  await pushPending();
  assert.equal(other.listings.shopee.auto, undefined);
  assert.equal(fake.state.items.get('9000002').price, 99);
  assert.deepEqual(parseItemRef('https://shopee.com.br/product/1/22?x=3'), { shopId: '1', itemId: '22' });
  assert.equal(parseItemRef('https://shopee.com.br/minha-loja', ''), null);
});

test('token vencido: renova sozinho e refaz a chamada', async () => {
  fake.state.tokens.access = 'outro';
  await touchShopeeProducts([{ id: 'a', stock: 60 }]);
  await pushPending({ retryNow: true });
  assert.equal(remote(await shopeeItem(first)).stock, 4);
  assert.equal((await entryOf(first)).error, '');
  fake.state.tokens = { access: 'x', refresh: 'x' }; // autorização cancelada lá
  await touchShopeeProducts([{ id: 'a', stock: 45 }]);
  await pushPending({ retryNow: true });
  assert.match((await entryOf(first)).error, /venceu/);
  const { url } = await startLink(owner);
  fake.state.codes.add('codigo-novo');
  await finishLink(owner, { code: 'codigo-novo', shopId: SHOP_ID, state: new URL(url).searchParams.get('state') });
  await pushPending({ retryNow: true });
  assert.equal(remote(await shopeeItem(first)).stock, 3);
});

test('pedidos: entram na tela Pedidos, seguem a Shopee e avisam só os novos', async () => {
  const now = Math.floor(Date.now() / 1000);
  fake.state.orders.set('SN1', fakeOrder('SN1', 'READY_TO_SHIP', { at: now - 3600 }));
  fake.state.orders.set('SN2', fakeOrder('SN2', 'UNPAID', { at: now - 1800 }));
  outbox = [];
  assert.deepEqual(await syncOrders(), { received: 2 });
  assert.equal(outbox.length, 0, 'na primeira vez não avisa');
  const { orders, markets: linked } = await listOrders(owner);
  const order = orders.find(o => o.number === 'SN1');
  assert.deepEqual(linked, ['shopee']);
  assert.deepEqual([order.status, order.totals.total, order.transitions, order.customer], ['pago', 129.9, [], { name: 'maria.rural' }]);
  assert.ok(!JSON.stringify(order).includes('Rua'), 'não guarda o endereço');
  await assert.rejects(moveOrder(owner, 'shopee-SN1', { to: 'separando' }), /painel de lá/);

  fake.state.orders.set('SN2', fakeOrder('SN2', 'READY_TO_SHIP', { at: now }));
  fake.state.orders.set('SN1', fakeOrder('SN1', 'IN_CANCEL', { at: now }));
  await syncOrders();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].title, 'Venda na Shopee');
  const changed = await store.get(C.orders, 'shopee-SN1');
  assert.equal(changed.status, 'pago', 'pedido de cancelamento não muda a situação');
  assert.match(changed.attention, /pediu para cancelar/);
  assert.deepEqual(await syncOrders(), { received: 0 });
  assert.equal(outbox.length, 1, 'sem repetir aviso');
});

test('desligar: para de mexer na Shopee e volta para o modo à mão', async () => {
  await assert.rejects(unlink(site), /dono ou o gerente/);
  await unlink(owner);
  shopee.resetShopeeCache();
  assert.equal((await shopeeItem(first)).can.shopee, false);
  const before = fake.state.calls.length;
  await touchShopeeProducts([{ id: 'a', stock: 999 }]);
  await pushPending();
  assert.equal(fake.state.calls.length, before);
});
