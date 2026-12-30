// Agente de IA dos anúncios: o dono manda preparar, o agente pesquisa, pega a foto da página do
// produto, preenche o anúncio (só o que está em branco) e deixa em "Preparando" para Vendas na
// internet conferir. O Claude e os sites são falsos aqui: nenhum teste gasta crédito.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-agente-'));
process.env.DATA_BACKEND = 'local';
process.env.DATA_DIR = dir;
process.env.MEDIA_DIR = path.join(dir, 'media');
process.env.UNIPLUS_API_URL = '';
process.env.BLOB_READ_WRITE_TOKEN = '';
process.env.ANTHROPIC_API_KEY = 'chave-de-teste';
process.env.AGENT_MODEL = 'claude-haiku-5-5';

// PNG 800x800 (só o cabeçalho importa para o agente).
function png(width, height) {
  const b = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'ascii'); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b;
}
const PAGE = 'https://www.fabricante.com.br/racao-pitty-15kg';
const html = `<html><head>
  <meta property="og:image" content="https://cdn.fabricante.com.br/banner-faixa.png">
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Ração Pitty","image":["https://cdn.fabricante.com.br/pitty-15kg.png","https://cdn.fabricante.com.br/pequena.png"]}</script>
  </head><body></body></html>`;
const fetched = [];
globalThis.fetch = async url => {
  url = String(url);
  fetched.push(url);
  if (url === PAGE) return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  if (url.endsWith('pitty-15kg.png')) return new Response(png(800, 800), { status: 200, headers: { 'content-type': 'image/png' } });
  if (url.endsWith('pequena.png')) return new Response(png(120, 120), { status: 200, headers: { 'content-type': 'image/png' } });
  if (url.endsWith('banner-faixa.png')) return new Response(png(1600, 300), { status: 200, headers: { 'content-type': 'image/png' } });
  throw new Error(`fetch inesperado: ${url}`);
};

const { getStore, C } = await import('../server/store/index.js');
const agent = await import('../server/services/listing-agent.js');
const { selectProduct, getQueueItem, updateContent } = await import('../server/services/queue.js');

// Claude falso: 1ª chamada = pesquisa (pausa uma vez, como numa busca longa); 2ª = o anúncio em JSON.
const requests = [];
let listingAnswer;
const goodCheck = { sameProduct: true, sizeOk: true, photosOk: true, textOk: true, dimsFromPage: true, problems: [] };
let checkAnswer = goodCheck;
agent.setAgentClient({
  messages: {
    async create(params) {
      requests.push(params);
      const usage = { input_tokens: 20_000, output_tokens: 1_500, server_tool_use: { web_search_requests: 2 } };
      if (params.system.startsWith('Você confere anúncios')) return { stop_reason: 'end_turn', usage: { input_tokens: 4_000, output_tokens: 200 }, content: [{ type: 'text', text: JSON.stringify(checkAnswer) }] };
      if (params.tools && requests.length === 1) {
        return { stop_reason: 'pause_turn', usage, content: [{ type: 'server_tool_use', id: 'srv1', name: 'web_search', input: { query: 'ração pitty 15 kg' } }] };
      }
      if (params.tools) {
        return {
          stop_reason: 'end_turn', usage,
          content: [
            { type: 'web_fetch_tool_result', tool_use_id: 'srv2', content: { type: 'web_fetch_result', url: 'https://outra-loja.com.br/pitty', content: {} } },
            { type: 'text', text: `Ração Pitty para cães adultos, 15 kg, marca Pitty.\nPAGINA: ${PAGE}` }
          ]
        };
      }
      return { stop_reason: 'end_turn', usage: { input_tokens: 5_000, output_tokens: 800 }, content: [{ type: 'text', text: JSON.stringify(listingAnswer) }] };
    }
  }
});

const owner = { id: 'dono', name: 'Fellipe', role: 'owner', active: true };
const site = { id: 'vendas', name: 'Uedder', role: 'site', active: true };

test('mandou preparar: o agente pesquisa, pega a foto certa e preenche; fica para conferir', async () => {
  await getStore().bulkSet(C.products, [{ id: 'p1', sku: '14926', name: 'RACAO PITTY 15KG', category: 'RACAO', unit: 'UN', basePrice: 68, stock: 5 }]);
  await getStore().set(C.users, owner.id, owner);
  await getStore().set(C.users, site.id, site);
  listingAnswer = {
    title: 'Ração Pitty Cães Adultos 15 kg', description: 'Ração completa para cães adultos de todos os portes, com carne e cereais.\n\nOfereça água fresca.',
    short: 'Ração para cães adultos, 15 kg.', brand: 'Pitty', pet: 'cao', siteCategory: 'racao-caes',
    measureValue: 15, measureUnit: 'kg', weightKg: 15.3, heightCm: 70, widthCm: 45, lengthCm: 12,
    specs: [{ label: 'Fase', value: 'Adulto' }], seoTitle: 'Ração Pitty Cães Adultos 15 kg', seoDescription: 'Ração Pitty para cães adultos.',
    photos: [1, 2, 9], dimsEstimated: true, sameProduct: true, notes: ''
  };

  const chosen = await selectProduct(owner, { productId: 'p1', channels: [{ id: 'site' }] });
  assert.equal(chosen.agent.status, 'pending'); // entrou na fila do agente
  await agent.runInBackground();

  const item = await getQueueItem(site, chosen.id);
  assert.equal(item.stage, 'preparing'); // nunca manda para aprovação sozinho
  assert.equal(item.agent.status, 'done');
  assert.equal(item.content.title, 'Ração Pitty Cães Adultos 15 kg'); // trocou o nome do sistema
  assert.equal(item.content.brand, 'Pitty');
  assert.equal(item.content.siteCategory, 'racao-caes');
  assert.deepEqual([item.content.measureValue, item.content.measureUnit], [15, 'kg']);
  // Só a foto boa: a faixa (banner) e a pequena ficam de fora, e o número 9 não existe.
  assert.equal(item.content.imageRefs.length, 1);
  assert.ok(fs.existsSync(path.join(process.env.MEDIA_DIR, item.content.imageRefs[0])));
  assert.deepEqual(item.agent.sources, [PAGE, 'https://outra-loja.com.br/pitty']);
  // Custo: 4 chamadas ao Claude (pausa + fim da pesquisa + anúncio + segunda conferência) e 4 buscas.
  assert.equal(item.agent.usage.calls, 4);
  assert.equal(item.agent.usage.searches, 4);
  assert.ok(item.agent.costUsd > 0.04 && item.agent.costUsd < 0.06, String(item.agent.costUsd));
  // Medidas da embalagem: nunca em branco; quando estimadas, ficam marcadas e com recado para conferir.
  assert.deepEqual([item.content.heightCm, item.content.widthCm, item.content.lengthCm, item.content.weightKg], [70, 45, 12, 15.3]);
  assert.equal(item.agent.dimsEstimated, true);
  assert.match(item.agent.notes, /ESTIMADOS/);
  assert.match(requests[0].system, /MEDIDAS:/);
  assert.ok(requests[2].output_config.format.schema.required.includes('dimsEstimated'));
  // Quem confere corrigiu a medida: o aviso "estimadas" sai.
  const fixed = await updateContent(site, chosen.id, { heightCm: 68 });
  assert.equal(fixed.agent.dimsEstimated, false);
  assert.equal(fixed.agent.dimsCheckedBy, 'Uedder');
  // A pesquisa usa o modelo econômico com busca e leitura de páginas; o anúncio sai em formato fixo.
  assert.equal(requests[0].model, 'claude-haiku-5-5');
  assert.deepEqual(requests[0].tools.map(t => t.type), ['web_search_20250305', 'web_fetch_20250910']);
  assert.equal(requests[1].messages.length, 2); // retomou a pausa com a resposta anterior
  assert.equal(requests[2].output_config.format.type, 'json_schema');
  assert.ok(requests[2].messages[0].content.some(b => b.type === 'image'));
  // Na tela: quem confere vê o botão de pesquisar de novo.
  assert.equal(item.can.runAgent, true);
});

test('não apaga o que a equipe já preencheu', () => {
  const current = { title: 'Meu título', description: '', brand: 'Marca da equipe', measureValue: 10, measureUnit: 'kg', imageRefs: ['produtos/minha.jpg'] };
  const merged = agent.mergeContent(current, { title: 'Outro', description: 'Texto novo bem completo', brand: 'Outra', measureValue: 3, measureUnit: 'comp', pet: 'gato', siteCategory: 'x' }, ['produtos/nova.png'], [{ id: 'racao-gatos' }], 'NOME DO SISTEMA');
  assert.equal(merged.title, 'Meu título');
  assert.equal(merged.description, 'Texto novo bem completo');
  assert.equal(merged.brand, 'Marca da equipe');
  assert.deepEqual([merged.measureValue, merged.measureUnit], [10, 'kg']);
  assert.deepEqual(merged.imageRefs, ['produtos/minha.jpg']);
  assert.equal(merged.pet, 'gato');
  assert.equal(merged.siteCategory, ''); // categoria que não existe no site não entra
});

test('falhou: guarda o motivo em português e não trava a fila', async () => {
  await getStore().bulkSet(C.products, [{ id: 'p2', sku: '1', name: 'PRODUTO X', category: 'X', unit: 'UN', basePrice: 10, stock: 1 }]);
  agent.setAgentClient({ messages: { async create() { return { stop_reason: 'refusal', usage: { input_tokens: 10, output_tokens: 0 }, content: [] }; } } });
  const chosen = await selectProduct(owner, { productId: 'p2', channels: [{ id: 'site' }] });
  await agent.runInBackground();
  const item = await getQueueItem(site, chosen.id);
  assert.equal(item.agent.status, 'failed');
  assert.match(item.agent.error, /Prepare este anúncio à mão/);
  assert.equal(item.stage, 'selected');
  assert.equal(item.can.runAgent, true); // "Tentar de novo"
});

test('fotos e endereços: lê JSON-LD, og:image e galerias; nunca rede interna', () => {
  const found = agent.imagesInPage(`<meta property="og:image" content="/img/a.jpg"><img data-zoom-image="https://loja.com/arquivos/ids/123/b.webp"><img src="https://loja.com/logo.png">`, 'https://loja.com/p/1');
  assert.deepEqual(found, ['https://loja.com/img/a.jpg', 'https://loja.com/arquivos/ids/123/b.webp']);
  assert.equal(agent.safeUrl('https://192.168.0.10/x.jpg'), false);
  assert.equal(agent.safeUrl('http://loja.com/x.jpg'), false);
  assert.equal(agent.safeUrl('https://localhost/x.jpg'), false);
  assert.equal(agent.safeUrl('https://loja.com.br/x.jpg'), true);
  // JPEG: tamanho lido do cabeçalho (SOF0).
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(agent.imageSize(jpg), { width: 800, height: 600, type: 'image/jpeg' });
  assert.deepEqual(agent.pagesFrom('PAGINA: https://a.com/p).\nPAGINA: http://b.com/q'), ['https://a.com/p']);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
