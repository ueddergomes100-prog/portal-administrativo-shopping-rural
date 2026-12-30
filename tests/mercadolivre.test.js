// Mercado Livre de ponta a ponta contra um de mentira (tests/helpers/fake-mercadolivre.js): ligar a conta,
// colocar à venda, preço e estoque automáticos, pausa, anúncio feito à mão, publicar sozinho, recusas e pedidos.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createFakeMercadoLivre, fakeMlOrder, fakeShipment, CLIENT_ID, CLIENT_SECRET, SELLER_ID } from './helpers/fake-mercadolivre.js';

const fake = createFakeMercadoLivre();
const base = await fake.listen();
Object.assign(process.env, {
  DATA_BACKEND: 'local', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'sr-ml-')), UNIPLUS_API_URL: '', ANTHROPIC_API_KEY: 'chave-de-teste',
  SHOPEE_PARTNER_ID: '', SHOPEE_PARTNER_KEY: '', MERCADOLIVRE_CLIENT_ID: CLIENT_ID, MERCADOLIVRE_CLIENT_SECRET: CLIENT_SECRET,
  MERCADOLIVRE_API_URL: base, MERCADOLIVRE_AUTH_URL: `${base}/auth`, PORTAL_PUBLIC_URL: 'https://portal.exemplo.com'
});

const { config } = await import('../server/config.js');
config.mercadoLivre.raceWaitMs = 5;
const { getStore, C } = await import('../server/store/index.js');
const ml = await import('../server/integrations/mercadolivre.js');
const { startLink, finishLink, unlink } = await import('../server/services/mercadolivre-link.js');
const { mercadoLivreSync: sync, checkStatuses } = await import('../server/services/mercadolivre-sync.js');
const { syncOrders } = await import('../server/services/mercadolivre-orders.js');
const { parseItemRef } = await import('../server/services/mercadolivre-listing.js');
const { shortName } = await import('../server/services/market-content.js');
const { listIntegrations } = await import('../server/services/integrations.js');
const { listOrders } = await import('../server/services/orders.js');
const { moveOrder } = await import('../server/services/store.js');
const { updateWorkflow } = await import('../server/services/settings.js');
const { setPushSender, savePushToken } = await import('../server/services/push.js');
const agent = await import('../server/services/listing-agent.js');
const queue = await import('../server/services/queue.js');

const photo = await sharp({ create: { width: 400, height: 200, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 1 } } }).webp().toBuffer();
const realFetch = globalThis.fetch;
globalThis.fetch = (url, options) => (String(url).includes('blob.vercel-storage.com') ? Promise.resolve(new Response(photo)) : realFetch(url, options));
let outbox = [];
setPushSender(async (tokens, data) => { outbox.push(data); return tokens.map(() => null); });
// IA de mentira: só responde a escolha de características.
let answers = [];
let asked = null;
agent.setAgentClient({ messages: { async create(params) {
  asked = params;
  return { stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 50 }, content: [{ type: 'text', text: JSON.stringify({ answers }) }] };
} } });
after(() => fake.close());

const owner = { id: 'dono', name: 'Fellipe', role: 'owner', active: true };
const site = { id: 'vendas', name: 'Uedder', role: 'site', active: true };
const marketing = { id: 'mkt', name: 'Ana', role: 'marketing', active: true };
const store = getStore();
const remote = item => fake.state.items.get(item.listings.mercadolivre.externalId);
const attr = (item, id) => remote(item).attributes.find(a => a.id === id);
const view = id => queue.getQueueItem(site, id);
const publish = (id, input = { auto: true }) => queue.publishToMarket(site, 'mercadolivre', id, input);
const count = (method, start) => fake.state.calls.filter(c => c.method === method && c.path.startsWith(start)).length;
const content = {
  title: 'Ração Golden para cães adultos 15 kg', description: 'Ração <b>completa</b> para cães adultos 🐶, sabor carne.',
  imageRefs: ['a', 'b'].map(n => `https://lev5qdloyafsv6fg.public.blob.vercel-storage.com/produtos/racao-${n}.webp`),
  brand: 'Golden', measureValue: 15, measureUnit: 'kg', heightCm: 12.4, widthCm: 40, lengthCm: 60, specs: [{ label: 'Sabor', value: 'Carne' }]
};
async function approved(id, { price = 150, stock = 300, extra = {}, item: more = {} } = {}) {
  await store.set(C.products, id, { id, sku: id, name: `RACAO ${id}`, unit: 'KG', basePrice: 10, stock });
  const item = await queue.selectProduct(owner, { productId: id, channels: [{ id: 'mercadolivre', price }] });
  await store.update(C.queue, item.id, { stage: 'approved', sellAs: { factor: 15, description: 'SACO 15 KG', barcode: '7891000315507' }, content: { ...item.content, ...content, ...extra }, ...more });
  return item.id;
}
async function link() {
  const { url } = await startLink(site);
  return finishLink(site, fake.authorize(url));
}

test('sem a conta ligada, nada muda: continua à mão', async () => {
  for (const u of [owner, site]) { await store.set(C.users, u.id, u); await savePushToken(u, { token: `t-${u.id}`, device: 'Android' }); }
  const id = await approved('solto');
  assert.equal((await view(id)).can.mercadolivre, false);
  await assert.rejects(publish(id), /ainda não está ligada/);
  const saved = await queue.recordListing(site, id, 'mercadolivre', { url: 'https://produto.mercadolivre.com.br/MLB-3999999999-racao-_JM' });
  assert.equal(saved.listings.mercadolivre.auto, undefined);
  assert.equal((await listIntegrations()).find(i => i.id === 'mercadolivre').status, 'awaiting_auth');
});

test('ligar a conta: só quem pode, com o pedido certo, uma vez, e nada de senha à mostra', async () => {
  await assert.rejects(startLink(marketing), /dono, o gerente/);
  const { url } = await startLink(site);
  const q = new URL(url).searchParams;
  assert.deepEqual([q.get('redirect_uri'), q.get('client_id'), q.get('code_challenge_method')], ['https://portal.exemplo.com/conexao-mercado-livre', CLIENT_ID, 'S256']);
  assert.ok(!url.includes(CLIENT_SECRET));
  const back = fake.authorize(url);
  await assert.rejects(finishLink(site, { ...back, state: 'a'.repeat(48) }), /não vale mais/);
  await assert.rejects(finishLink(owner, back), /não vale mais/, 'pedido de outra pessoa');
  assert.deepEqual(await finishLink(site, back), { shopName: 'SHOPPINGRURAL' });
  await assert.rejects(finishLink(site, back), /não vale mais/, 'o mesmo retorno duas vezes');
  const saved = JSON.stringify(await store.get(C.secrets, 'mercadolivre'));
  assert.ok(!saved.includes('acesso-') && !saved.includes('renova-'), 'tokens guardados cifrados');
  const card = (await listIntegrations()).find(i => i.id === 'mercadolivre');
  assert.deepEqual([card.status, card.linked, card.shopName], ['connected', true, 'SHOPPINGRURAL']);
  assert.ok(!JSON.stringify(card).includes(CLIENT_SECRET));
});

let first;
test('tela de conferência: categoria, marca e características já vêm preenchidas', async () => {
  first = await approved('a');
  const form = await queue.marketForm(site, 'mercadolivre', first);
  assert.equal(form.category.path, 'Pet Shop › Cachorros › Alimento › Rações');
  assert.deepEqual([form.brand, form.brandRequired, form.listingType, form.price, form.stock], ['Golden', true, 'gold_special', 150, 20]);
  const by = Object.fromEntries(form.attributes.map(a => [a.id, a]));
  assert.deepEqual(Object.keys(by), ['MODEL', 'FLAVOR', 'NET_WEIGHT'], 'só o que a pessoa precisa conferir');
  assert.deepEqual([by.FLAVOR.values, by.NET_WEIGHT.values, by.NET_WEIGHT.unit, by.MODEL.values], [['10'], ['15'], 'kg', ['Ração para cães adultos 15 kg']]);
  assert.deepEqual((await queue.marketForm(site, 'mercadolivre', first, { categoryId: 'MLB1081' })).category.id, 'MLB1081');
  assert.deepEqual(by.NET_WEIGHT.units, ['kg', 'g'], 'a medida padrão vem primeiro');
});

test('colocar à venda: manda tudo no formato pedido, e as medidas em números inteiros', async () => {
  const saved = await publish(first);
  const l = saved.listings.mercadolivre;
  assert.deepEqual([saved.stage, l.status, l.auto, l.contentError], ['published', 'done', true, undefined]);
  assert.match(l.url, /^https:\/\/produto\.mercadolivre\.com\.br\/MLB-/);
  const it = remote(saved);
  assert.deepEqual([it.family_name, it.price, it.available_quantity, it.currency_id, it.condition, it.shipping.mode], [content.title, 150, 20, 'BRL', 'new', 'me2']);
  assert.equal(it.pictures.length, 2);
  assert.deepEqual(['BRAND', 'FLAVOR', 'NET_WEIGHT', 'GTIN', 'SELLER_SKU', 'SELLER_PACKAGE_HEIGHT', 'SELLER_PACKAGE_WEIGHT'].map(id => attr(saved, id).value_name), ['Golden', 'Carne', '15 kg', '7891000315507', 'a', '13', '15000']);
  assert.equal(attr(saved, 'EMPTY_GTIN_REASON'), undefined);
  assert.equal(it.description, 'Ração bcompleta/b para cães adultos , sabor carne.');
  await assert.rejects(publish(first), /já está à venda/);
});

test('conta no modelo antigo manda o título; sem código de barras, declara o motivo', async () => {
  const id = await approved('sem-codigo', { item: { sellAs: null } });
  const saved = await publish(id);
  assert.equal(attr(saved, 'GTIN'), undefined);
  assert.equal(attr(saved, 'EMPTY_GTIN_REASON').value_id, '17055161');
});

test('estoque e preço mudam sozinhos; sem estoque pausa e volta quando chega', async () => {
  await sync.touchProducts([{ id: 'a', stock: 45 }]);
  await sync.pushPending();
  assert.equal(remote(await view(first)).available_quantity, 3);
  await queue.updatePricing(owner, first, { channels: [{ id: 'mercadolivre', price: 160 }] });
  await sync.pushPending();
  const item = await view(first);
  assert.deepEqual([remote(item).price, item.listings.mercadolivre.needsUpdate], [160, undefined]);
  await sync.touchProducts([{ id: 'a', stock: 0 }]);
  await sync.pushPending();
  assert.deepEqual([remote(item).status, remote(item).sub_status], ['paused', ['out_of_stock']]);
  await checkStatuses();
  assert.equal((await view(first)).listings.mercadolivre.statusError || '', '', 'sem estoque não é problema');
  await sync.touchProducts([{ id: 'a', stock: 300 }]);
  await sync.pushPending();
  assert.equal(remote(item).status, 'active');
  const before = fake.state.calls.length;
  await sync.pushPending();
  assert.equal(fake.state.calls.length, before, 'nada mudou, nada é mandado');
});

test('falha no meio: avisa no anúncio, tenta de novo e limpa o aviso', async () => {
  fake.state.fail['PUT /items/'] = () => fake.refuse(400, 'validation_error', 'x', [fake.cause('item.price.invalid', 'minimum of price 8')]);
  await store.update(C.products, 'a', { stock: 150 });
  await sync.touchProducts([{ id: 'a', stock: 150 }]);
  await sync.pushPending();
  assert.match((await view(first)).listings.mercadolivre.syncError, /Mercado Livre não aceitou/);
  fake.state.fail = {};
  assert.deepEqual(await sync.pushPending(), { sent: 0, failed: 0 }, 'espera 5 minutos');
  assert.deepEqual(await sync.reconcile(), { sent: 1, failed: 0 });
  assert.equal((await view(first)).listings.mercadolivre.syncError, '');

  // Recusado, mas o estoque voltou ao que já estava lá: o aviso some sem mandar nada.
  fake.state.fail['PUT /items/'] = () => fake.refuse(400, 'validation_error', 'x', [fake.cause('item.price.invalid', 'x')]);
  await sync.touchProducts([{ id: 'a', stock: 45 }]);
  await sync.pushPending();
  assert.notEqual((await view(first)).listings.mercadolivre.syncError, '');
  fake.state.fail = {};
  await sync.touchProducts([{ id: 'a', stock: 150 }]);
  await sync.pushPending();
  assert.equal((await view(first)).listings.mercadolivre.syncError, '');
});

test('tirar pausa lá; colocar de novo reativa o mesmo anúncio com os dados novos', async () => {
  const id = (await view(first)).listings.mercadolivre.externalId;
  const off = await queue.removeListing(site, first, 'mercadolivre');
  assert.equal(off.warning, undefined);
  assert.deepEqual(fake.state.items.get(id).sub_status, ['paused_by_seller']);
  await store.merge(C.queue, first, { content: { description: 'Texto novo.' } });
  const again = await publish(first);
  assert.equal(again.listings.mercadolivre.externalId, id);
  assert.deepEqual([remote(again).status, remote(again).description], ['active', 'Texto novo.']);
});

test('o Mercado Livre encerrou ou pediu correção: aparece no anúncio, e tirar não fica tentando para sempre', async () => {
  const it = remote(await view(first));
  Object.assign(it, { status: 'under_review', sub_status: ['waiting_for_patch'] });
  await checkStatuses();
  assert.match((await view(first)).listings.mercadolivre.statusError, /pediu uma correção/);
  Object.assign(it, { status: 'active', sub_status: [] });
  await checkStatuses();
  assert.equal((await view(first)).listings.mercadolivre.statusError, '');
  it.status = 'closed';
  await checkStatuses();
  assert.match((await view(first)).listings.mercadolivre.statusError, /encerrou/);
  assert.equal((await queue.removeListing(site, first, 'mercadolivre')).warning, undefined);
  const fresh = await publish(first);
  assert.notEqual(fresh.listings.mercadolivre.externalId, it.id, 'encerrado não volta: cria outro');
  assert.equal(fresh.listings.mercadolivre.statusError, undefined);
});

test('o que falta é dito em português, e dá para completar na tela', async () => {
  const id = await approved('b', { extra: { specs: [], heightCm: null } });
  await assert.rejects(publish(id), /medidas da embalagem/);
  const box = { weightKg: '15', heightCm: '10', widthCm: '40', lengthCm: '60' };
  const good = { name: 'Ração Golden 15 kg', categoryId: 'MLB1072', brand: 'Golden', listingType: 'gold_pro', box, attributes: { MODEL: { values: ['Adulto'] }, FLAVOR: { values: ['Peixe'] }, NET_WEIGHT: { values: ['15'], unit: 'kg' } } };
  await assert.rejects(publish(id, { ...good, attributes: {} }), /também pede: Modelo, Sabor, Peso da unidade/);
  await assert.rejects(publish(id, { ...good, brand: '' }), /pede a marca/);
  await assert.rejects(publish(id, { ...good, categoryId: 'MLB1071' }), /Escolha a categoria/);
  await assert.rejects(publish(id, { ...good, name: 'x'.repeat(61) }), /60/);
  fake.state.needBreed = true;
  await assert.rejects(publish(id, good), /também pede: Tamanho da raça/);
  await assert.rejects(publish(id, { ...good, attributes: { ...good.attributes, BREED_SIZE: { values: ['Gigante'] } } }), /opção da lista/);
  fake.state.needBreed = false;
  await store.merge(C.queue, id, { channels: [{ ...(await store.get(C.queue, id)).channels[0], price: 5 }] });
  await assert.rejects(publish(id, good), /abaixo do mínimo/);
  await store.merge(C.queue, id, { channels: [{ ...(await store.get(C.queue, id)).channels[0], price: 150 }] });
  const saved = await publish(id, good);
  assert.deepEqual([remote(saved).listing_type_id, attr(saved, 'FLAVOR').value_name], ['gold_pro', 'Peixe']);
  assert.equal((await queue.marketForm(site, 'mercadolivre', await approved('seguinte'))).listingType, 'gold_pro', 'a escolha vale para o próximo');
});

test('recusa da própria API vira frase com o nome do campo', async () => {
  const id = await approved('recusa');
  fake.state.fail['POST /items'] = ({ path: p }) => (p === '/items' ? fake.refuse(400, 'validation_error', 'x', [
    fake.cause('item.attributes.missing_required', 'The attributes [FLAVOR] are required for category [MLB1072].'), fake.cause('shipping.me2_adoption_mandatory', 'aviso', 'warning')
  ]) : null);
  await assert.rejects(publish(id), /Mercado Livre não aceitou: falta ou está errado: Sabor\.$/);
  fake.state.fail = {};
});

test('sem resposta, clique duplo e anúncio que a loja já tinha: nunca sai repetido', async () => {
  const id = await approved('dup');
  const results = await Promise.allSettled([publish(id), publish(id)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  const other = await approved('sumiu');
  fake.state.fail['POST /items'] = ({ path: p }) => (p === '/items' ? 'hang' : null);
  await assert.rejects(publish(other), /pode ter sido criado/);
  fake.state.fail = {};
  fake.state.items.set('MLB2222222222', { id: 'MLB2222222222', seller_id: SELLER_ID, status: 'active', sub_status: [], price: 99, available_quantity: 1, attributes: [{ id: 'SELLER_SKU', value_name: 'sumiu' }], variations: [], permalink: 'https://produto.mercadolivre.com.br/MLB-2222222222-x' });
  await assert.rejects(publish(other), /já tem um anúncio com este código .*MLB2222222222/);
  // Coloca o número: o portal passa a cuidar dele.
  const saved = await queue.recordListing(site, other, 'mercadolivre', { externalId: 'MLB2222222222' });
  await sync.pushPending();
  assert.deepEqual([saved.listings.mercadolivre.auto, remote(saved).price, remote(saved).available_quantity], [true, 150, 20]);
});

test('anúncio de outra loja, que não existe ou com variações dentro', async () => {
  const id = await approved('mao');
  fake.state.items.set('MLB1111111111', { id: 'MLB1111111111', seller_id: 1, status: 'active' });
  await assert.rejects(queue.recordListing(site, id, 'mercadolivre', { externalId: '1111111111' }), /outra loja/);
  await assert.rejects(queue.recordListing(site, id, 'mercadolivre', { externalId: 'MLB1111111112' }), /Não achei/);
  fake.state.items.set('MLB1111111113', { id: 'MLB1111111113', seller_id: SELLER_ID, status: 'active', variations: [{ id: 1 }] });
  assert.equal((await queue.recordListing(site, id, 'mercadolivre', { externalId: 'MLB1111111113' })).listings.mercadolivre.auto, undefined);
  assert.deepEqual(parseItemRef('https://produto.mercadolivre.com.br/MLB-3999999999-racao-_JM'), { itemId: 'MLB3999999999' });
  assert.deepEqual(parseItemRef('https://www.mercadolivre.com.br/racao/p/MLB123456?pdp_filters=item_id%3AMLB3999999998'), { itemId: 'MLB3999999998' });
  assert.equal(parseItemRef('https://www.mercadolivre.com.br/racao/p/MLB12345678'), null, 'página de catálogo não é o anúncio');
});

test('descrição que não foi: o anúncio fica no ar e a pessoa é avisada', async () => {
  const id = await approved('texto');
  fake.state.fail['PUT /items/'] = fake.state.fail['POST /items/'] = ({ path: p }) => (p.endsWith('/description') ? fake.refuse(500, 'internal', 'x') : null);
  const saved = await publish(id);
  fake.state.fail = {};
  assert.equal(saved.listings.mercadolivre.status, 'done');
  assert.match(saved.listings.mercadolivre.contentError, /descrição não foi.*Mudar dados no Mercado Livre/);
  const fixed = await publish(id, { name: 'Ração Golden 15 kg', categoryId: 'MLB1072', brand: 'Golden', attributes: { MODEL: { values: ['Adulto'] }, FLAVOR: { values: ['10'] }, NET_WEIGHT: { values: ['15'], unit: 'kg' } } });
  assert.deepEqual([fixed.listings.mercadolivre.contentError, remote(fixed).family_name], [undefined, 'Ração Golden 15 kg']);
});

test('publicar sozinho: a IA completa a ficha, e remédio ou falta de estoque param para alguém ver', async () => {
  const autoPublish = { id: owner.id, name: owner.name, at: new Date().toISOString() };
  await updateWorkflow(owner, { autopilot: true });
  const id = await approved('auto', { extra: { specs: [] }, item: { autoPublish } });
  answers = [{ id: 'FLAVOR', value: 'Frango', unit: '' }];
  const saved = await queue.publishAutoOnMarkets(id);
  assert.equal(saved.stage, 'published');
  assert.equal(attr(saved, 'FLAVOR').value_id, '11');
  assert.ok(saved.agent.costUsd > 0, 'o gasto entra na conta do mês');
  assert.match(asked.messages[0].content, /Sabor/);
  assert.equal(await queue.publishAutoOnMarkets(id), null, 'segunda rodada não repete');
  const twice = await approved('auto-duas', { item: { autoPublish } });
  await Promise.all([queue.publishAutoOnMarkets(twice), queue.publishAutoOnMarkets(twice)]);
  const one = (await view(twice)).listings.mercadolivre;
  assert.deepEqual([one.status, one.contentError || ''], ['done', ''], 'duas rodadas juntas: um anúncio e nenhum aviso');

  answers = [];
  const blank = await approved('auto-duvida', { extra: { specs: [] }, item: { autoPublish } });
  assert.match((await queue.publishAutoOnMarkets(blank)).listings.mercadolivre.contentError, /também pede: Sabor/);
  answers = [{ id: 'FLAVOR', value: 'Carne', unit: '' }, { id: 'NET_WEIGHT', value: '15', unit: 'quilos' }];
  const odd = await approved('auto-medida', { extra: { measureValue: null, measureUnit: '', weightKg: 15 }, item: { autoPublish } });
  assert.match((await queue.publishAutoOnMarkets(odd)).listings.mercadolivre.contentError, /também pede: Peso da unidade/, 'medida estranha não vira grama');
  const drug = await approved('auto-remedio', { extra: { title: 'Vermífugo para cães 15 kg' }, item: { autoPublish } });
  assert.match((await queue.publishAutoOnMarkets(drug)).listings.mercadolivre.contentError, /remédio ou veneno/);
  const empty = await approved('auto-vazio', { stock: 0, item: { autoPublish } });
  assert.match((await queue.publishAutoOnMarkets(empty)).listings.mercadolivre.contentError, /Sem estoque/);
  fake.state.fail['GET /'] = () => fake.refuse(503, 'unavailable', 'x');
  const offline = await approved('auto-fora', { item: { autoPublish } });
  assert.equal(await queue.publishAutoOnMarkets(offline), null, 'fora do ar: tenta na próxima rodada');
  fake.state.fail = {};
  assert.equal(queue.waitsForMarket(await store.get(C.queue, offline), 'mercadolivre'), true);
});

test('token vencido renova uma vez só, e outra função pode ter renovado antes', async () => {
  const expire = async () => { fake.state.tokens.access = 'outro'; };
  await expire();
  const before = count('POST', '/oauth/token');
  await Promise.all([ml.sellerCall('/users/me'), ml.sellerCall('/users/me'), ml.sellerCall('/users/me')]);
  assert.equal(count('POST', '/oauth/token') - before, 1);
  fake.state.tokens = { access: 'x', refresh: 'y' };
  await assert.rejects(ml.sellerCall('/users/me'), /ligação com o Mercado Livre venceu/);
  await link();
});

test('pedidos: entram na tela, seguem o envio, percebem o cancelamento e avisam só os novos', async () => {
  const now = Date.now();
  fake.state.orders.set('1', fakeMlOrder(1, { shipment: 71, at: now - 3600_000 }));
  fake.state.shipments.set('71', fakeShipment(71, 'ready_to_ship', 'ready_to_print'));
  fake.state.orders.set('2', fakeMlOrder(2, { status: 'payment_required', at: now - 1800_000 }));
  outbox = [];
  assert.deepEqual(await syncOrders(), { received: 2 });
  assert.equal(outbox.length, 0, 'na primeira vez não avisa');
  const { orders, markets } = await listOrders(owner);
  assert.deepEqual(markets, ['mercadolivre']);
  const order = orders.find(o => o.number === '1');
  assert.deepEqual([order.status, order.totals.total, order.transitions, order.customer, order.delivery.address], ['pago', 162.5, [], { name: 'MARIA_RURAL' }, { city: 'Sorocaba', state: 'SP' }]);
  assert.ok(order.shipBy);
  assert.ok(!/Flores|maria@|119/.test(JSON.stringify(order)), 'não guarda endereço, e-mail nem telefone');
  await assert.rejects(moveOrder(owner, 'mercadolivre-1', { to: 'separando' }), /painel de lá/);
  assert.deepEqual(await syncOrders(), { received: 0 }, 'sem novidade, nada é regravado');

  // O envio anda sem o pedido mudar, e o segundo é pago.
  fake.state.shipments.set('71', fakeShipment(71, 'shipped'));
  fake.state.orders.set('2', fakeMlOrder(2, { shipment: 72, at: now }));
  await syncOrders();
  assert.equal((await store.get(C.orders, 'mercadolivre-1')).status, 'enviado');
  assert.equal((await store.get(C.orders, 'mercadolivre-2')).status, 'pago', 'sem o envio ainda, entra assim mesmo');
  assert.deepEqual(outbox.map(o => o.title), ['Venda no Mercado Livre', 'Venda no Mercado Livre'].slice(0, outbox.length));
  assert.ok(outbox.length > 0);
  // Cancelado some da busca: é achado na conferência dos que estão em andamento.
  fake.state.orders.set('2', { ...fakeMlOrder(2, { status: 'cancelled', shipment: 72, at: now }), payments: [{ date_approved: new Date().toISOString() }] });
  await syncOrders();
  const cancelled = await store.get(C.orders, 'mercadolivre-2');
  assert.deepEqual([cancelled.status, cancelled.payment.status], ['cancelado', 'aprovado']);
  fake.state.fail['GET /orders/search'] = () => fake.refuse(503, 'unavailable', 'x');
  await assert.rejects(syncOrders(), /503/);
  assert.equal((await listIntegrations()).find(i => i.id === 'mercadolivre').status, 'error');
  fake.state.fail = {};
  await syncOrders();
  assert.equal((await listIntegrations()).find(i => i.id === 'mercadolivre').status, 'connected');
});

test('nome curto guarda o tamanho no fim', () => {
  const name = shortName('Ração Golden Fórmula para Cães Adultos de Porte Médio e Grande Sabor Frango e Arroz 15 kg', 60);
  assert.ok(name.length <= 60 && name.endsWith(' 15 kg'), name);
  assert.equal(shortName('Coleira azul', 60), 'Coleira azul');
});

test('conta de outro país não entra, e desligar para tudo', async () => {
  await assert.rejects(unlink(site), /dono ou o gerente/);
  await unlink(owner);
  const before = fake.state.calls.length;
  await sync.touchProducts([{ id: 'a', stock: 15 }]);
  assert.equal(fake.state.calls.length, before);
  fake.state.siteId = 'MLA';
  await assert.rejects(link(), /Brasil/);
  assert.equal(await ml.linkedSellerId(), null);
});
