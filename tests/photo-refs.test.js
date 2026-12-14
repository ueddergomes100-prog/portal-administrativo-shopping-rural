// Fotos com endereço comprido (como as do agente de IA): não podem ser cortadas ao salvar; as que já
// ficaram cortadas são consertadas achando na nuvem o arquivo que começa com o pedaço guardado.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-fotos-'));
process.env.DATA_BACKEND = 'local';
process.env.DATA_DIR = dir;
process.env.UNIPLUS_API_URL = '';

const { getStore, C } = await import('../server/store/index.js');
const { setBlobLister, looksTruncatedBlob } = await import('../server/files.js');
const { selectProduct, updateContent, repairPhotoRefs, getQueueItem } = await import('../server/services/queue.js');

const owner = { id: 'dono', name: 'Fellipe', role: 'owner', active: true };
const site = { id: 'vendas', name: 'Uedder', role: 'site', active: true };
const BASE = 'https://lev5qdloyafsv6fg.public.blob.vercel-storage.com/produtos/2026-12/';
const LONG = BASE + 'tapete-higienico-slim-odor-block-30-un-keldog-1-Xk3fP9qLm2RtYv8WnB4cDzA1sE6gHj.webp';

test('endereço comprido de foto fica inteiro ao salvar', async () => {
  await getStore().bulkSet(C.products, [{ id: 'p1', sku: '1', name: 'TAPETE HIGIENICO SLIM ODOR BLOCK 30 UN KELDOG', category: 'Pet', unit: 'UN', basePrice: 50, stock: 3 }]);
  for (const u of [owner, site]) await getStore().set(C.users, u.id, u);
  const item = await selectProduct(owner, { productId: 'p1', channels: [{ id: 'site' }] });
  assert.ok(LONG.length > 120);
  const saved = await updateContent(site, item.id, { imageRefs: [LONG] });
  assert.deepEqual(saved.content.imageRefs, [LONG]);
});

test('foto que já ficou cortada é consertada pelo começo do endereço', async () => {
  const cut = LONG.slice(0, 120);
  assert.equal(looksTruncatedBlob(cut), true);
  assert.equal(looksTruncatedBlob(LONG), false);
  const [item] = await getStore().list(C.queue);
  await getStore().update(C.queue, item.id, { content: { ...item.content, imageRefs: [cut, 'produtos/antiga.jpg'] } });

  const asked = [];
  setBlobLister(async ({ prefix }) => {
    asked.push(prefix);
    return { blobs: [{ pathname: LONG.replace(BASE.replace('/produtos/2026-12/', '/'), ''), url: LONG, uploadedAt: '2026-12-14T10:00:00Z' }] };
  });
  const r = await repairPhotoRefs(site);
  assert.deepEqual([r.items, r.fixed, r.missing.length], [1, 1, 0]);
  assert.equal(asked[0], 'produtos/2026-12/' + cut.slice(BASE.length));
  assert.deepEqual((await getQueueItem(site, item.id)).content.imageRefs, [LONG, 'produtos/antiga.jpg']);
  await assert.rejects(() => repairPhotoRefs({ id: 'm', name: 'Mkt', role: 'marketing' }), /dono, o gerente ou Vendas/);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
