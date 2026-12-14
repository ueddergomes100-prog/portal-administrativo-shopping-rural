// O dono escolheu a variação errada (KG em vez do saco de 20 kg): quem prepara troca em qualquer etapa
// (menos guardado ou em promoção); o preço de cada lugar vira o preço da loja da variação nova.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-variacao-'));
process.env.DATA_BACKEND = 'local';
process.env.DATA_DIR = dir;
process.env.UNIPLUS_API_URL = '';

const { getStore, C } = await import('../server/store/index.js');
const { selectProduct, changeSellAs, updateContent, transitionQueue, getQueueItem } = await import('../server/services/queue.js');

const owner = { id: 'dono', name: 'Fellipe', role: 'owner', active: true };
const site = { id: 'vendas', name: 'Uedder', role: 'site', active: true };
const marketing = { id: 'mkt', name: 'Marketing', role: 'marketing', active: true };
const product = {
  id: '5771', sku: '5771', name: 'RACAO QUATREE GOURMET ADULTO RMG S/CORANTES 20KG', category: 'Ração', unit: 'KG',
  basePrice: 9, cost: 6, stock: 8869.99,
  packages: [{ id: 'SC20', unit: 'SC', description: 'SACO 20 KG', factor: 20, price: 169.9, stock: 443, cost: 120 }]
};

test('quem prepara troca KG pelo saco; o preço vira o do saco; vale até depois de à venda', async () => {
  await getStore().bulkSet(C.products, [product]);
  for (const u of [owner, site, marketing]) await getStore().set(C.users, u.id, u);

  // O dono escolheu sem variação: foi como KG, a R$ 9,00.
  const item = await selectProduct(owner, { productId: '5771', channels: [{ id: 'site' }, { id: 'mercadolivre' }] });
  assert.equal(item.sellAs, null);
  assert.equal(item.channels[0].price, 9);
  assert.equal((await getQueueItem(site, item.id)).can.changeSellAs, true);

  const fixed = await changeSellAs(site, item.id, { packageId: 'SC20' });
  assert.equal(fixed.sellAs.id, 'SC20');
  assert.deepEqual(fixed.channels.map(c => c.price), [169.9, 169.9]); // os dois lugares com o preço do saco
  assert.equal(fixed.productSnapshot.stock, 443);                    // estoque em sacos
  const log = await getStore().list(C.audit);
  assert.ok(log.some(e => e.action === 'queue.sell_as' && /SACO 20 KG/.test(e.summary)));

  // Quem não prepara nem aprova não troca; depois de mandar para aprovação, ninguém troca por aqui.
  await assert.rejects(() => changeSellAs(marketing, item.id, { packageId: '' }), /prepara/);
  await assert.rejects(() => changeSellAs(site, item.id, { packageId: 'nao-existe' }), /não existe/);
  await updateContent(site, item.id, {
    title: 'Ração Quatree Gourmet Adulto 20 kg', description: 'Ração completa para cães adultos de raças médias e grandes.',
    imageRefs: ['https://exemplo.public.blob.vercel-storage.com/q.webp'], brand: 'Quatree', siteCategory: 'racao-caes', pet: 'cao',
    measureValue: 20, measureUnit: 'kg', short: 'Sem corantes, 20 kg.'
  });
  await transitionQueue(site, item.id, { to: 'review' });

  // Já aprovado e no site: ainda dá para trocar; o preço do site muda na hora.
  const approved = await transitionQueue(owner, item.id, { to: 'approved' });
  assert.equal(approved.listings.site.status, 'done');
  assert.equal((await getQueueItem(site, item.id)).can.changeSellAs, true);
  const back = await changeSellAs(site, item.id, { packageId: '' });
  assert.equal(back.sellAs, null);
  assert.equal(back.channels.find(c => c.id === 'site').price, 9);

  // Em promoção não troca (o preço da promoção era da variação antiga).
  await getStore().update(C.queue, item.id, { promotion: { id: 'p1', name: 'Black Friday', start: '2026-01-01', end: '2099-12-31' } });
  await assert.rejects(() => changeSellAs(site, item.id, { packageId: 'SC20' }), /promoção "Black Friday"/);
  // Guardado também não.
  await getStore().update(C.queue, item.id, { promotion: null, stage: 'archived' });
  assert.equal((await getQueueItem(site, item.id)).can.changeSellAs, false);
  await assert.rejects(() => changeSellAs(site, item.id, { packageId: 'SC20' }), /guardado/);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
