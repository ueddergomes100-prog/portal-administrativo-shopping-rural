// "Publicar sozinho" (Ajustes › Equipe): o que o dono manda vender o agente prepara, confere e coloca à
// venda; com dúvida, para e espera gente. Claude e sites falsos: nenhum teste gasta crédito nem publica.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-sozinho-'));
Object.assign(process.env, { DATA_BACKEND: 'local', DATA_DIR: dir, MEDIA_DIR: path.join(dir, 'media'), UNIPLUS_API_URL: '', BLOB_READ_WRITE_TOKEN: '', ANTHROPIC_API_KEY: 'chave-de-teste', SHOPEE_PARTNER_ID: '', SHOPEE_PARTNER_KEY: '' });

const png = Buffer.alloc(64);
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
png.writeUInt32BE(13, 8); png.write('IHDR', 12, 'ascii'); png.writeUInt32BE(800, 16); png.writeUInt32BE(800, 20);
globalThis.fetch = async url => (String(url).endsWith('.png')
  ? new Response(png, { headers: { 'content-type': 'image/png' } })
  : new Response('<meta property="og:image" content="https://cdn.fabrica.com.br/foto.png">', { headers: { 'content-type': 'text/html' } }));

const { getStore, C } = await import('../server/store/index.js');
const agent = await import('../server/services/listing-agent.js');
const { updateWorkflow } = await import('../server/services/settings.js');
const { selectProduct, getQueueItem, transitionQueue, updateContent, requestAgent, waitsForMarket, includePending, pendingForAuto } = await import('../server/services/queue.js');

const owner = { id: 'dono', name: 'Fellipe', role: 'owner', active: true };
const site = { id: 'vendas', name: 'Uedder', role: 'site', active: true };
const ok = { sameProduct: true, sizeOk: true, photosOk: true, textOk: true, dimsFromPage: true, problems: [] };
let check = ok;
let listing = {};
const briefs = [];
agent.setAgentClient({ messages: { async create(params) {
  const usage = { input_tokens: 1000, output_tokens: 100 };
  const say = text => ({ stop_reason: 'end_turn', usage, content: [{ type: 'text', text }] });
  if (params.system.startsWith('Você confere anúncios')) { if (check instanceof Error) throw check; return say(JSON.stringify(check)); }
  if (params.tools) { briefs.push(params.messages[0].content); return say('Ração Boa 15 kg.\nPAGINA: https://fabrica.com.br/p'); }
  return say(JSON.stringify({
    title: 'Ração Boa Cães Adultos 15 kg', description: 'Ração completa para cães adultos de todos os portes.', short: 'Ração 15 kg.', brand: 'Boa', pet: 'cao',
    siteCategory: 'racao-caes', measureValue: 15, measureUnit: 'kg', weightKg: 15.2, heightCm: 70, widthCm: 45, lengthCm: 12, specs: [], seoTitle: '', seoDescription: '',
    photos: [1], dimsEstimated: false, sameProduct: true, notes: '', ...listing
  }));
} } });

let n = 0;
// Escolhe um produto novo e espera o agente terminar.
async function sell(user, { name = 'RACAO BOA 15KG', channels = ['site'], product = {} } = {}) {
  const id = `p${++n}`;
  await getStore().bulkSet(C.products, [{ id, sku: id, name, category: 'RACAO', unit: 'UN', basePrice: 100, stock: 5, ...product }]);
  const { id: item } = await selectProduct(user, { productId: id, channels: channels.map(c => ({ id: c })) });
  await agent.runInBackground();
  return getQueueItem(site, item);
}

test('desligado: o agente prepara e para; nada vai ao ar', async () => {
  await getStore().set(C.users, owner.id, owner);
  await getStore().set(C.users, site.id, site);
  const item = await sell(owner);
  assert.equal(item.stage, 'preparing');
  assert.equal(item.autoPublish, undefined);
  assert.equal((await transitionQueue(site, item.id, { to: 'review' })).stage, 'review'); // espera o dono
});

test('só o dono liga, e uma caixinha não mexe na outra', async () => {
  await assert.rejects(() => updateWorkflow(site, { autopilot: true }), /Só o dono/);
  await updateWorkflow(owner, { split: true });
  assert.deepEqual(await updateWorkflow(owner, { autopilot: true }), { split: true, autopilot: true });
});

test('ligado: o dono manda vender e o anúncio vai ao site sozinho, em nome dele', async () => {
  const item = await sell(owner, { product: { barcode: '7891000315507' } });
  assert.equal(item.stage, 'published');
  assert.equal(item.listings.site.status, 'done');
  assert.equal(item.approvedBy.id, 'dono');
  assert.deepEqual(item.agent.doubts, []);
  assert.match(briefs.at(-1), /7891000315507/); // pesquisa pelo código de barras
  assert.equal((await getStore().get(C.integrations, 'agent')).waiting, false);
});

test('em dúvida: não publica, diz o motivo, e quem corrige coloca à venda sem nova aprovação', async () => {
  listing = { dimsEstimated: true };
  const item = await sell(owner);
  listing = {};
  assert.equal(item.stage, 'preparing');
  assert.match(item.agent.doubts.join(' '), /estimados/);
  await agent.runInBackground();
  assert.equal((await getQueueItem(site, item.id)).stage, 'preparing'); // outra rodada não publica
  await updateContent(site, item.id, { heightCm: 68 });
  assert.equal((await getQueueItem(site, item.id)).transitions.find(t => t.to === 'review').label, 'Colocar à venda');
  assert.equal((await transitionQueue(site, item.id, { to: 'review' })).stage, 'published');
});

test('a segunda conferência segura o que a primeira deixou passar', async () => {
  const cases = [
    [{ ...ok, sameProduct: false, problems: ['A foto é da linha filhotes.'] }, /mesmo produto.*filhotes/],
    [{ ...ok, photosOk: false }, /fotos/], [{ ...ok, sizeOk: false }, /tamanho/], [{ ...ok, textOk: false }, /texto/],
    [{ ...ok, dimsFromPage: false }, /estimados/], [new Error('fora do ar'), /segunda conferência não terminou/]
  ];
  for (const [answer, reason] of cases) {
    check = answer;
    const item = await sell(owner);
    assert.equal(item.stage, 'preparing', String(reason));
    assert.match(item.agent.doubts.join(' '), reason);
  }
  check = ok;
  const wrongSize = await sell(owner, { name: 'RACAO BOA 10,1KG' }); // sem IA: 10,1 kg no sistema, 15 kg no título
  assert.match(wrongSize.agent.doubts.join(' '), /diferente do nome no sistema/);
  assert.equal(wrongSize.stage, 'preparing');
});

test('tamanho no nome e no título: compara em qualquer unidade', () => {
  assert.equal(agent.sizeConflict('RACAO 15KG', 'Ração 15 kg'), false);
  assert.equal(agent.sizeConflict('RACAO 1KG', 'Ração 1000 g'), false);
  assert.equal(agent.sizeConflict('SHAMPOO 500ML', 'Shampoo 1 litro'), true);
  assert.equal(agent.sizeConflict('COLEIRA M', 'Coleira 200 g'), false); // o sistema não diz: não acusa
  assert.equal(agent.sizeConflict('ANTIPULGAS 10 A 25KG', 'Antipulgas para cães de 10 a 25 kg'), false);
});

test('remédio ou veneno em marketplace, e falta de dado, esperam gente', async () => {
  const med = await sell(owner, { name: 'VERMIFUGO BOA 15KG', channels: ['site', 'shopee'] });
  assert.equal(med.stage, 'preparing');
  assert.match(med.agent.doubts.join(' '), /remédio/);
  listing = { pet: '' };
  const noPet = await sell(owner);
  listing = {};
  assert.equal(noPet.stage, 'preparing');
  assert.match(noPet.agent.doubts.join(' '), /pet/);
});

test('Shopee sem ligação: vai ao site e espera; o que já saiu em planilha nunca vai de novo', async () => {
  const item = await sell(owner, { channels: ['site', 'shopee'] });
  assert.equal(item.stage, 'approved');
  assert.equal(item.listings.site.status, 'done');
  assert.equal(waitsForMarket(item, 'shopee'), true);
  assert.equal(waitsForMarket({ ...item, listings: { shopee: { status: 'idle', sheetAt: '2026-12-16' } } }, 'shopee'), false);
  assert.equal(waitsForMarket({ ...item, autoPublish: null }, 'shopee'), false);
});

test('ligar com pendentes: entram junto, menos o devolvido; medida estimada antes não passa por conferida', async () => {
  const { default: sharp } = await import('sharp');
  const realPhoto = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#aa3322' } }).png().toBuffer();

  await updateWorkflow(owner, { autopilot: false });
  for (const i of await getStore().list(C.queue)) await getStore().remove(C.queue, i.id);
  const usePhoto = async item => {
    fs.writeFileSync(path.join(process.env.MEDIA_DIR, item.content.imageRefs[0]), realPhoto); // a do teste só tem cabeçalho
    return item;
  };
  const ready = await usePhoto(await sell(owner));
  listing = { dimsEstimated: true };
  const guessed = await usePhoto(await sell(owner));
  const waiting = await usePhoto(await sell(owner));
  await transitionQueue(site, waiting.id, { to: 'review' });
  const sentBack = await usePhoto(await sell(owner));
  await transitionQueue(site, sentBack.id, { to: 'review' });
  await transitionQueue(owner, sentBack.id, { to: 'preparing', note: 'Trocar a foto' });

  await updateWorkflow(owner, { autopilot: true });
  assert.equal(await pendingForAuto(site), 0);
  assert.equal(await pendingForAuto(owner), 3);
  assert.equal(await includePending(owner), 3);
  // Só ESTE produto continua sem medida publicada: o agente responde "estimado" para todos nesta rodada.
  await agent.runInBackground();
  const stage = async i => (await getQueueItem(site, i.id)).stage;
  assert.equal(await stage(waiting), 'published');
  assert.equal(await stage(sentBack), 'preparing');
  assert.equal(await stage(guessed), 'preparing');
  assert.match((await getQueueItem(site, guessed.id)).agent.doubts.join(' '), /estimados/);
  assert.equal(await stage(ready), 'published'); // as medidas dele já eram de uma página
  // Nova pesquisa acha a medida de verdade: troca o chute e publica.
  listing = { heightCm: 66 };
  await requestAgent(site, guessed.id);
  await agent.runInBackground();
  listing = {};
  const fixed = await getQueueItem(site, guessed.id);
  assert.deepEqual([fixed.stage, fixed.content.heightCm], ['published', 66]);
  assert.equal(await includePending(site), 0);
});

test('devolvido, pessoa sem acesso ou chave desligada: volta a esperar aprovação', async () => {
  const item = await sell(owner);
  const back = await transitionQueue(owner, item.id, { to: 'preparing', note: 'Trocar a foto' });
  assert.equal(back.autoPublish, null);
  await requestAgent(site, item.id); // quem só pede para refazer não vira aprovação
  await agent.runInBackground();
  assert.equal((await getQueueItem(site, item.id)).stage, 'preparing');

  await getStore().update(C.users, owner.id, { active: false });
  assert.equal((await sell(owner)).stage, 'review');
  await getStore().update(C.users, owner.id, { active: true });

  check = { ...ok, photosOk: false };
  const held = await sell(owner);
  check = ok;
  await updateWorkflow(owner, { autopilot: false });
  assert.equal((await transitionQueue(site, held.id, { to: 'review' })).stage, 'review');
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
