// Anúncios, "Marcar vários": conferir as variações de vários numa lista só, trocar todas de uma vez
// (um aviso só para o dono) e mandar vários para o agente de IA.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-lote-anuncios-'));
process.env.DATA_BACKEND = 'local';
process.env.DATA_DIR = dir;
process.env.UNIPLUS_API_URL = '';
process.env.ANTHROPIC_API_KEY = 'chave-de-teste';

const { getStore, C } = await import('../server/store/index.js');
const { setPushSender, savePushToken } = await import('../server/services/push.js');
const agent = await import('../server/services/listing-agent.js');
const { selectProduct, variationsFor, bulkSellAs, bulkAgent, getQueueItem } = await import('../server/services/queue.js');

// O Claude de mentira recusa na hora: aqui só importa que os anúncios entram na fila do agente.
agent.setAgentClient({ messages: { async create() { return { stop_reason: 'refusal', usage: { input_tokens: 1, output_tokens: 0 }, content: [] }; } } });
let outbox = [];
setPushSender(async (tokens, data) => { outbox.push({ tokens: [...tokens].sort(), ...data }); return tokens.map(() => null); });

const owner = { id: 'dono', name: 'Fellipe', role: 'owner', active: true };
const site = { id: 'vendas', name: 'Uedder', role: 'site', active: true };
const racao = (id, price) => ({
  id, sku: id, name: `RACAO ${id} 20KG`, category: 'Ração', unit: 'KG', basePrice: 9, stock: 400,
  packages: [{ id: `SC-${id}`, unit: 'SC', description: 'SACO 20 KG', factor: 20, price, stock: 20 }]
});

test('lista as variações dos marcados e troca várias de uma vez, com um aviso só', async () => {
  const store = getStore();
  for (const u of [owner, site]) { await store.set(C.users, u.id, u); await savePushToken(u, { token: `t-${u.id}`, device: 'Android' }); }
  await store.bulkSet(C.products, [racao('r1', 169.9), racao('r2', 189.9), { id: 'p3', sku: 'p3', name: 'COLEIRA', category: 'Pet', unit: 'UN', basePrice: 30, stock: 5 }]);
  const ids = [];
  for (const productId of ['r1', 'r2', 'p3']) ids.push((await selectProduct(owner, { productId, channels: [{ id: 'site' }] })).id);
  // As três já foram para o agente ao serem escolhidas; esperamos a rodada terminar.
  await agent.runInBackground();
  outbox = [];

  const { rows, without } = await variationsFor(site, { ids });
  assert.equal(rows.length, 2);
  assert.equal(without, 1); // a coleira não tem variação
  assert.deepEqual(rows[0].options.map(o => o.value), ['', 'SC-r1']);
  assert.equal(rows[0].current, '');

  const r = await bulkSellAs(site, { changes: [{ id: ids[0], packageId: 'SC-r1' }, { id: ids[1], packageId: 'SC-r2' }, { id: ids[2], packageId: 'nao-existe' }] });
  assert.deepEqual(r.results.map(x => x.ok), [true, true, false]);
  assert.equal((await getQueueItem(site, ids[0])).channels[0].price, 169.9);
  assert.equal((await getQueueItem(site, ids[1])).channels[0].price, 189.9);
  const sent = outbox.filter(m => m.tokens.includes('t-dono'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, '2 variações trocadas');
});

test('preparar vários com IA: só os que estão em preparo e ainda não estão com o agente', async () => {
  const items = (await getStore().list(C.queue)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  // Um deles já foi aprovado e outro já está com o agente: ficam de fora.
  await getStore().update(C.queue, items[0].id, { stage: 'approved' });
  await getStore().update(C.queue, items[1].id, { agent: { status: 'pending', requestedAt: new Date().toISOString() } });
  const r = await bulkAgent(site, { ids: items.map(i => i.id) });
  assert.equal(r.queued, 1);
  assert.deepEqual(r.skipped.map(s => s.reason).sort(), ['já passou da etapa de preparo', 'o agente já está preparando']);
  await assert.rejects(() => bulkAgent(site, { ids: [] }), /Marque pelo menos um/);
  await agent.runInBackground();
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
