// Planilha "Adicionar em massa" da Shopee: entra sozinho na lista o que foi marcado para a Shopee, o
// arquivo sai dentro do modelo oficial, as fotos em JPG e "Já subi" põe à venda.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import sharp from 'sharp';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-planilha-'));
fs.mkdirSync(path.join(dir, 'media'));
process.env.DATA_BACKEND = 'local';
process.env.DATA_DIR = dir;
process.env.MEDIA_DIR = path.join(dir, 'media');
process.env.UNIPLUS_API_URL = '';
process.env.PORTAL_PUBLIC_URL = '';

const { getStore, C } = await import('../server/store/index.js');
const { setPushSender } = await import('../server/services/push.js');
const { selectProduct, updateContent, transitionQueue, updatePricing, listQueue, getQueueItem, recordListing } = await import('../server/services/queue.js');
const { sheetScreen, downloadSheet, confirmSheet, saveSheetBoxes, sheetPhoto, alertsOf } = await import('../server/services/shopee-sheet.js');
const { validGtin } = await import('../server/services/market-content.js');
const { dashboard } = await import('../server/services/dashboard.js');
const { isOnSale } = await import('../public/shared/domain.js');
const { buildSheet } = await import('../server/integrations/shopee-sheet.js');
setPushSender(async tokens => tokens.map(() => null));

const owner = { id: 'dono', name: 'Fellipe', role: 'owner', active: true };
const site = { id: 'vendas', name: 'Uedder', role: 'site', active: true };
const marketing = { id: 'mkt', name: 'Artes', role: 'marketing', active: true };
const origin = 'https://portal.teste';

// Leitor independente do que escreve: devolve { B7: 'texto', K7: 89.9 } da aba "Modelo".
function readBack(buffer) {
  const files = unzipSync(new Uint8Array(buffer));
  const plain = t => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const texts = strFromU8(files['xl/sharedStrings.xml']).split('<si>').slice(1).map(si => plain([...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(m => m[1]).join('')));
  const cells = {};
  for (const [, ref, attrs, value] of strFromU8(files['xl/worksheets/sheet2.xml']).matchAll(/<c r="([A-Z]+\d+)"([^>]*)><v>([^<]*)<\/v><\/c>/g)) {
    cells[ref] = /t="s"/.test(attrs) ? texts[Number(value)] : Number(value);
  }
  return cells;
}

const ids = {};
const content = (name, extra = {}) => ({
  title: `Ração ${name} 15 kg`, description: 'Ração completa para cães adultos.\nSabor carne & arroz <premium> por $1.', brand: 'Quatree',
  siteCategory: 'racao-caes', pet: 'cao', measureValue: 15, measureUnit: 'kg', short: 'Ração para cães', imageRefs: ['racao.webp'],
  heightCm: 60.2, widthCm: 40, lengthCm: 12, ...extra
});

test('marcou para a Shopee: entra sozinho na lista, cada um no seu lugar', async () => {
  await sharp({ create: { width: 800, height: 400, channels: 3, background: '#1b7a43' } }).webp().toFile(path.join(dir, 'media', 'racao.webp'));
  const store = getStore();
  await store.set(C.users, site.id, site);
  await store.bulkSet(C.products, ['pronto', 'caixa', 'zerado', 'novo', 'sosite'].map(id => ({
    id, sku: id, name: `RACAO ${id}`, category: 'Ração', unit: 'UN', basePrice: 100, stock: id === 'zerado' ? 0 : 7.8, packages: []
  })));
  for (const id of ['pronto', 'caixa', 'zerado', 'novo', 'sosite']) {
    ids[id] = (await selectProduct(owner, { productId: id, channels: [id === 'sosite' ? { id: 'site', price: 89.9 } : { id: 'shopee', price: 89.9 }] })).id;
  }
  for (const id of ['pronto', 'caixa', 'zerado']) {
    await updateContent(site, ids[id], content(id, id === 'caixa' ? { heightCm: null, widthCm: null, lengthCm: null } : {}));
    await transitionQueue(site, ids[id], { to: 'review' });
    await transitionQueue(owner, ids[id], { to: 'approved' });
  }
  const screen = await sheetScreen(site);
  const group = Object.fromEntries(screen.items.map(i => [i.sku, i.group]));
  assert.deepEqual(group, { pronto: 'ready', caixa: 'box', zerado: 'fix', novo: 'preparing' });
  assert.match(screen.items.find(i => i.sku === 'zerado').reasons.join(), /sem estoque/);
  assert.equal(screen.canUse, true);
  await assert.rejects(sheetScreen(marketing), /para quem coloca/);
  // Cartões e Início: atalho para a planilha e um lembrete só.
  assert.equal((await listQueue(site, { lite: true })).find(i => i.id === ids.pronto).can.sheet, true);
  const todo = (await dashboard(site)).todo.filter(t => t.route === 'planilha-shopee' || t.title.startsWith('Colocar à venda'));
  assert.deepEqual(todo.map(t => t.title), ['Subir 3 produtos na Shopee']);
});

test('peso e medidas na própria tela: o produto passa para os prontos', async () => {
  const { results } = await saveSheetBoxes(site, { items: [{ id: ids.caixa, box: { weightKg: 15, heightCm: 50, widthCm: 30, lengthCm: 10 } }] });
  assert.deepEqual(results.map(r => [r.ok, r.missing]), [[true, []]]);
  assert.equal((await sheetScreen(site)).items.find(i => i.sku === 'caixa').group, 'ready');
});

test('peso e medidas estimados pela IA: só ficam prontos depois que alguém confere', async () => {
  const store = getStore();
  const groupNow = async () => (await sheetScreen(site)).items.find(i => i.sku === 'caixa');
  await store.merge(C.queue, ids.caixa, { agent: { status: 'done', dimsEstimated: true } });
  const before = await groupNow();
  assert.deepEqual([before.group, before.boxEstimated, before.photos], ['box', true, 1]);
  await assert.rejects(downloadSheet(site, { ids: [ids.caixa] }, { origin }), /Nenhum dos marcados/);
  await saveSheetBoxes(site, { items: [{ id: ids.caixa, box: before.box }] }); // conferiu e estava certo
  assert.equal((await groupNow()).group, 'ready');
  assert.equal((await store.get(C.queue, ids.caixa)).agent.dimsCheckedBy, site.name);
});

test('salvar todos: vários de uma vez, e o que der errado não derruba os outros', async () => {
  const box = { weightKg: 15, heightCm: 60.2, widthCm: 40, lengthCm: 12 };
  const { results } = await saveSheetBoxes(site, { items: [{ id: ids.pronto, box }, { id: 'nao-existe', box }, { id: ids.caixa, box: { ...box, heightCm: 50 } }] });
  assert.deepEqual(results.map(r => r.ok), [true, false, true]);
  assert.equal((await getStore().get(C.queue, ids.caixa)).content.heightCm, 50);
});

test('a planilha sai no modelo oficial, com cada dado na coluna certa', async () => {
  const out = await downloadSheet(site, { ids: [ids.pronto, ids.caixa, ids.zerado, ids.novo] }, { origin });
  assert.equal(out.count, 2);
  assert.equal(out.left, 2); // sem estoque e sem aprovação ficam de fora
  const cells = readBack(Buffer.from(out.data, 'base64'));
  const r = [7, 8].find(n => cells[`D${n}`] === 'pronto');
  assert.equal(cells[`B${r}`], 'Ração pronto 15 kg');
  assert.equal(cells[`C${r}`], 'Ração completa para cães adultos.\nSabor carne & arroz <premium> por $1.');
  assert.deepEqual([cells[`K${r}`], cells[`L${r}`], cells[`AA${r}`]], [89.9, 7, 15]);
  assert.deepEqual([cells[`AB${r}`], cells[`AC${r}`], cells[`AD${r}`]], [12, 40, 61]); // comprimento, largura, altura (arredonda para cima)
  assert.match(cells[`R${r}`], new RegExp(`^${origin}/api/shopee/fotos/.+\\.jpg$`));
  assert.equal(cells[`A${r}`], undefined); // categoria: a Shopee escolhe
  assert.equal(cells.AE7, undefined); // envio: "não edite esta coluna"
  assert.equal(cells.B9, undefined);
  ids.photo = cells[`R${r}`].match(/fotos\/(.+)\/([a-f0-9]+)\.jpg$/).slice(1);
  const item = (await sheetScreen(site)).items.find(i => i.sku === 'pronto');
  assert.equal(item.group, 'sent');
  await assert.rejects(downloadSheet(owner, { ids: [ids.novo] }, { origin }), /Nenhum dos marcados|cada um faz/i);
});

test('a foto sai em JPG quadrado, e só a de anúncio aprovado para a Shopee', async () => {
  const photo = await sheetPhoto(...ids.photo);
  const meta = await sharp(photo.__bytes).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', 1200, 1200]);
  await assert.rejects(sheetPhoto(ids.photo[0], 'abc123'), /não encontrada/);
  await assert.rejects(sheetPhoto(ids.novo, ids.photo[1]), /não encontrada/);
});

test('"Já subi": fica à venda; se o preço mudou depois da planilha, pede para atualizar', async () => {
  await updatePricing(owner, ids.caixa, { channels: [{ id: 'shopee', price: 95 }] });
  assert.equal((await sheetScreen(site)).items.find(i => i.sku === 'caixa').priceChanged, true);
  const { results } = await confirmSheet(site, { ids: [ids.pronto, ids.caixa, ids.zerado] });
  assert.deepEqual(results.map(r => r.ok), [true, true, false]); // o sem estoque não foi em planilha nenhuma
  const pronto = await getQueueItem(site, ids.pronto);
  assert.equal(pronto.stage, 'published');
  assert.equal(pronto.listings.shopee.viaSheet, true);
  assert.equal(pronto.listings.shopee.needsUpdate, undefined);
  assert.equal((await getQueueItem(site, ids.caixa)).listings.shopee.needsUpdate, true);
  assert.deepEqual((await sheetScreen(site)).items.map(i => i.sku).sort(), ['novo', 'zerado']);
  // Atualizou lá sem ter o link: confirma mesmo assim.
  assert.equal((await recordListing(site, ids.caixa, 'shopee', {})).listings.shopee.needsUpdate, undefined);
});

test('publicou num lugar: sai dos pendentes de lá e conta como à venda', () => {
  const item = { stage: 'approved', channels: [{ id: 'site' }, { id: 'shopee' }], listings: { site: { status: 'done' }, shopee: { status: 'idle' } } };
  assert.deepEqual([isOnSale(item), isOnSale(item, 'site'), isOnSale(item, 'shopee'), isOnSale(item, 'mercadolivre')], [true, true, false, false]);
  assert.equal(isOnSale({ ...item, stage: 'preparing' }), false); // voltou para correção: ainda pede trabalho
  assert.equal(isOnSale({ ...item, stage: 'blocked' }, 'site'), false);
});

test('avisos: pacote acima do limite, remédio ou veneno e foto repetida', () => {
  const item = (extra, name = 'Comedouro') => ({ productSnapshot: { name }, content: { title: name, weightKg: 2, heightCm: 10, widthCm: 10, lengthCm: 10, imageRefs: ['racao.webp'], ...extra } });
  assert.deepEqual(alertsOf(item()), []);
  assert.deepEqual(alertsOf(item({ weightKg: 30, heightCm: 120, widthCm: 40, lengthCm: 40 })), []);
  assert.match(alertsOf(item({ weightKg: 40 })).join(), /30 kg/);
  assert.match(alertsOf(item({ lengthCm: 150 })).join(), /Caixa grande/);
  assert.match(alertsOf(item({ heightCm: 90, widthCm: 90, lengthCm: 90 })).join(), /Caixa grande/);
  assert.match(alertsOf(item({}, 'Vermífugo Cães 10 kg')).join(), /Remédio ou veneno/);
  assert.match(alertsOf(item(), new Map([['racao.webp', 2]])).join(), /foto repetida/i);
});

test('código de barras: só o que confere vai para a Shopee', () => {
  assert.equal(validGtin('7891000100103'), '7891000100103');
  assert.equal(validGtin('7891000100104'), ''); // dígito errado
  assert.equal(validGtin('2000000000008'), ''); // etiqueta interna
  assert.equal(validGtin(''), '');
});

test('o resto do modelo continua igual ao que a Shopee mandou', () => {
  const original = unzipSync(new Uint8Array(fs.readFileSync(new URL('../server/assets/shopee-modelo-2026-12-16.xlsx', import.meta.url))));
  const made = unzipSync(new Uint8Array(buildSheet([{ name: 'A', description: 'B', sku: 'C', price: 1, stock: 1, gtin: '', weight: 1, length: 1, width: 1, height: 1, photos: [] }])));
  assert.deepEqual(Object.keys(made).sort(), Object.keys(original).sort());
  for (const name of Object.keys(original)) {
    if (['xl/worksheets/sheet2.xml', 'xl/sharedStrings.xml'].includes(name)) continue;
    assert.ok(Buffer.from(made[name]).equals(Buffer.from(original[name])), name);
  }
  assert.ok(strFromU8(made['xl/worksheets/sheet2.xml']).startsWith(strFromU8(original['xl/worksheets/sheet2.xml']).split('</sheetData>')[0]));
});
