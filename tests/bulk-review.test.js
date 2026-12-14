// Anúncios, "Marcar vários" (parte 2): conferir vários numa lista só (fotos, nome, o que falta),
// tirar a foto errada e mandar para aprovação de uma vez; o dono aprova vários e já entram no site.
// Também: "Salvar e preparar com IA" manda TODOS os marcados, não só os que trocaram de variação.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-conferir-varios-'));
process.env.DATA_BACKEND = 'local';
process.env.DATA_DIR = dir;
process.env.UNIPLUS_API_URL = '';
process.env.ANTHROPIC_API_KEY = 'chave-de-teste';

const { getStore, C } = await import('../server/store/index.js');
const { setPushSender, savePushToken } = await import('../server/services/push.js');
const agent = await import('../server/services/listing-agent.js');
const {
  selectProduct, updateContent, bulkSellAs, reviewList, bulkSendForApproval, bulkApprove, listQueue, getQueueItem
} = await import('../server/services/queue.js');

agent.setAgentClient({ messages: { async create() { return { stop_reason: 'refusal', usage: { input_tokens: 1, output_tokens: 0 }, content: [] }; } } });
let outbox = [];
setPushSender(async (tokens, data) => { outbox.push({ tokens: [...tokens].sort(), ...data }); return tokens.map(() => null); });

const owner = { id: 'dono', name: 'Fellipe', role: 'owner', active: true };
const site = { id: 'vendas', name: 'Uedder', role: 'site', active: true };
const foto = n => `https://lev5qdloyafsv6fg.public.blob.vercel-storage.com/produtos/2026-12/racao-${n}-AbCdEf123.webp`;
const racao = id => ({
  id, sku: id, name: `RACAO ${id} 15KG`, category: 'Ração', unit: 'KG', basePrice: 10, stock: 300,
  packages: [{ id: `SC-${id}`, unit: 'SC', description: 'SACO 15 KG', factor: 15, price: 150, stock: 20 }]
});
const completo = n => ({
  title: `Ração ${n} 15 kg`, description: 'Ração completa para cães adultos de porte médio, sabor carne.',
  imageRefs: [foto(`${n}-a`), foto(`${n}-b`)], brand: 'Quatree', siteCategory: 'racao-caes', pet: 'cao',
  measureValue: 15, measureUnit: 'kg', short: 'Ração para cães adultos'
});
const ids = [];

test('"Salvar e preparar com IA" manda todos os marcados, não só os que trocaram', async () => {
  const store = getStore();
  for (const u of [owner, site]) { await store.set(C.users, u.id, u); await savePushToken(u, { token: `t-${u.id}`, device: 'Android' }); }
  await store.bulkSet(C.products, ['a', 'b', 'c', 'd'].map(racao));
  for (const productId of ['a', 'b', 'c', 'd']) ids.push((await selectProduct(owner, { productId, channels: [{ id: 'site' }] })).id);
  await agent.runInBackground();
  // A IA já preparou o "d"; os outros três estão parados (sem agente).
  for (const id of ids.slice(0, 3)) await store.update(C.queue, id, { agent: null });
  await store.update(C.queue, ids[3], { agent: { status: 'done' } });
  const r = await bulkSellAs(site, { changes: [{ id: ids[0], packageId: 'SC-a' }], prepare: true, ids });
  // 3 vão para a IA (o que trocou e os dois parados); o "d" já foi preparado e não mudou: fica.
  assert.equal(r.agent.queued, 3);
  assert.deepEqual(r.agent.skipped.map(s => s.reason), ['a IA já preparou']);
  await agent.runInBackground();
});

test('lista leve para os cartões: sem descrição nem histórico', async () => {
  await updateContent(site, ids[0], completo('a'));
  const [full] = (await listQueue(site)).filter(i => i.id === ids[0]);
  const [lite] = (await listQueue(site, { lite: true })).filter(i => i.id === ids[0]);
  assert.ok(full.content.description);
  assert.equal(lite.content.description, undefined);
  assert.equal(lite.stageHistory, undefined);
  assert.equal(lite.content.imageRefs.length, 1);
  assert.ok(lite.can.editContent);
  assert.ok(JSON.stringify(lite).length < JSON.stringify(full).length);
});

test('conferir vários: tira a foto errada, corrige o nome e manda para aprovação de uma vez', async () => {
  await updateContent(site, ids[1], completo('b'));
  await updateContent(site, ids[2], { title: 'Ração c', imageRefs: [] }); // incompleto
  const { rows } = await reviewList(site, { ids: ids.slice(0, 3) });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(r => r.missing.length === 0), [true, true, false]);
  assert.ok(rows.every(r => r.canSend && r.canEdit && !r.canApprove));
  assert.ok(rows[2].missing.includes('pelo menos uma foto'));

  outbox = [];
  const { results } = await bulkSendForApproval(site, {
    items: [
      { id: ids[0], send: true, imageRefs: [foto('a-b')], title: 'Ração A Quatree 15 kg' }, // tirou a 1ª foto
      { id: ids[1], send: true },
      { id: ids[2], send: true } // falta coisa: não vai, mas não para os outros
    ]
  });
  assert.deepEqual(results.map(x => x.ok), [true, true, false]);
  assert.match(results[2].error, /pelo menos uma foto/);
  const a = await getQueueItem(site, ids[0]);
  assert.equal(a.stage, 'review');
  assert.deepEqual(a.content.imageRefs, [foto('a-b')]);
  assert.equal(a.content.title, 'Ração A Quatree 15 kg');
  // Um aviso só para o dono, com os dois.
  const toOwner = outbox.filter(m => m.tokens.includes('t-dono'));
  assert.equal(toOwner.length, 1);
  assert.equal(toOwner[0].title, '2 anúncios esperando sua aprovação');
});

test('aprovar vários: entram no site na hora, com um aviso só para Vendas na internet', async () => {
  await assert.rejects(() => bulkApprove(site, { ids }), /Quem aprova/);
  const { rows } = await reviewList(owner, { ids });
  assert.deepEqual(rows.filter(r => r.canApprove).map(r => r.id), [ids[0], ids[1]]);
  outbox = [];
  const { results } = await bulkApprove(owner, { ids: [ids[0], ids[1], ids[2]] });
  assert.deepEqual(results.map(x => x.ok), [true, true, false]);
  assert.ok(results.slice(0, 2).every(x => x.onSite && x.stage === 'published'));
  const a = await getQueueItem(owner, ids[0]);
  const b = await getQueueItem(owner, ids[1]);
  assert.equal(a.listings.site.status, 'done');
  assert.notEqual(a.slug, b.slug);
  const toSite = outbox.filter(m => m.tokens.includes('t-vendas'));
  assert.equal(toSite.length, 1);
  assert.equal(toSite[0].title, '2 anúncios aprovados');
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
