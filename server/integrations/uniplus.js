// Conector UniPlus: lê o catálogo da API local do UniPlus e grava em `products`.
// O UniPlus é a fonte de SKU, estoque e preço-base — o portal nunca escreve esses campos por conta própria.
//
// Formato esperado de GET {UNIPLUS_API_URL}/api/erp/products:
//   { data: [{ id_produto, sku, nome_produto, nome_categoria, preco, estoque, preco_custo?, embalagens?, ... }] }
// Se a API do UniPlus da loja tiver outro formato, ajuste apenas `mapProduct`.
import { config } from '../config.js';
import { getStore, C } from '../store/index.js';
import { setIntegrationState } from '../services/integrations.js';
import { invalidateProductCache } from '../services/products.js';
import { touchCatalogProducts } from '../services/catalog.js';
import { touchShopeeProducts } from '../services/shopee-sync.js';
import { mercadoLivreSync } from '../services/mercadolivre-sync.js';
import { readShards, writeShards, shardOf, ALL_SHARDS } from '../services/product-shards.js';

const numberOrNull = value => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));

// Embalagens são alternativas de venda do mesmo produto no UniPlus. O estoque
// continua na unidade base, portanto também calculamos uma reserva segura caso
// uma API mais antiga não envie `estoque` para cada embalagem.
function mapPackages(value, stock, cost) {
  if (!Array.isArray(value)) return [];
  return value.map(item => {
    const factor = numberOrNull(item.fator ?? item.factor ?? item.fator_conversao);
    const price = numberOrNull(item.preco ?? item.price);
    const unit = String(item.unidade ?? item.unit ?? '').trim();
    if (!unit || !factor || factor <= 0 || price === null) return null;
    const packageStock = numberOrNull(item.estoque ?? item.stock);
    return {
      id: String(item.id ?? '').trim(),
      unit,
      description: String(item.descricao ?? item.description ?? unit).trim() || unit,
      factor,
      price,
      stock: Math.max(0, Math.floor(packageStock ?? (Number(stock) / factor))),
      barcode: String(item.codigo_barras ?? item.codigoBarras ?? item.barcode ?? '').trim(),
      ecommerce: item.envia_ecommerce === true || item.enviaEcommerce === true || Number(item.envia_ecommerce) === 1,
      cost: cost === null ? null : Number((cost * factor).toFixed(6))
    };
  }).filter(Boolean);
}

export function mapProduct(item) {
  const id = String(item.id_produto ?? item.id ?? '').trim();
  if (!id) return null;
  const stock = Number(item.estoque ?? item.saldo ?? 0) || 0;
  const cost = numberOrNull(item.preco_custo ?? item.custo ?? item.custo_medio);
  return {
    id,
    sku: String(item.sku ?? item.codigo ?? '').trim(),
    name: String(item.nome_produto ?? item.nome ?? '').trim() || 'Produto sem nome',
    category: String(item.nome_categoria ?? item.categoria ?? '').trim() || 'Sem categoria',
    basePrice: Number(item.preco ?? item.preco_venda ?? 0) || 0,
    // Custo é opcional: se a API do UniPlus não enviar, o portal só não mostra a margem.
    cost,
    stock,
    unit: String(item.unidade ?? '').trim(),
    // Código de barras da unidade (o das embalagens vem em cada uma): é o que mais acerta a pesquisa do agente.
    barcode: String(item.codigo_barras ?? item.codigoBarras ?? item.ean ?? item.barcode ?? '').trim(),
    packages: mapPackages(item.embalagens ?? item.packages, stock, cost)
  };
}

export async function fetchUniplusCatalog() {
  if (!config.uniplus.apiUrl) throw new Error('UNIPLUS_API_URL não configurada.');
  const url = config.uniplus.apiUrl.replace(/\/$/, '') + '/api/erp/products';
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`A API do UniPlus respondeu com status ${response.status}.`);
  const payload = await response.json();
  const rows = Array.isArray(payload) ? payload : payload.data;
  if (!Array.isArray(rows)) throw new Error('Resposta do UniPlus sem a lista de produtos (campo data).');
  return rows.map(mapProduct).filter(Boolean);
}

// Campos que vêm do UniPlus. Só grava no banco o produto em que algum deles mudou.
const FIELDS = ['sku', 'name', 'category', 'basePrice', 'cost', 'stock', 'unit', 'barcode', 'packages'];
// Objetos/arrays precisam ser serializados: `String(array)` viraria apenas
// "[object Object]" e uma alteração de preço ou fator da embalagem passaria
// despercebida pelo conector.
export const productKey = p => FIELDS.map(f => {
  const value = p[f];
  return value && typeof value === 'object' ? JSON.stringify(value) : value ?? '';
}).join('|');

// Compara com a última leitura (Map id -> chave) e devolve só o que mudou.
export function diffCatalog(previous, items) {
  return items.filter(item => previous.get(item.id) !== productKey(item));
}

// Grava o catálogo recebido. Compara com a lista em fatias (product-shards.js) e grava SÓ o que
// mudou — nunca lê a coleção `products` inteira (cota do Firestore).
// - mode 'partial': compara só os itens enviados.
// - mode 'full': além disso, marca como `missingFromUniplus` o que sumiu do UniPlus (nada é
//   apagado — o dono decide). A lista completa vem em `items` ou, quando o conector manda os
//   produtos em lotes, só os códigos em `allIds`.
// Se mudou o estoque de produto que está no site, o catálogo do site é atualizado.
export async function saveCatalog(items, { mode = 'full', source = 'uniplus', allIds = null } = {}) {
  const store = getStore();
  const at = new Date().toISOString();
  const full = mode === 'full';
  const shards = await readShards(full ? ALL_SHARDS : items.map(i => shardOf(i.id)));
  const current = new Map();
  for (const list of shards.values()) for (const p of Object.values(list)) current.set(p.id, p);
  const changed = items.filter(item => {
    const known = current.get(item.id);
    return !known || known.missingFromUniplus || productKey(known) !== productKey(item);
  });
  let missing = [];
  if (full) {
    const incoming = new Set((allIds || items.map(i => i.id)).map(String));
    missing = [...current.values()].filter(p => !incoming.has(p.id) && !p.missingFromUniplus)
      .map(p => ({ id: p.id, missingFromUniplus: true, syncedAt: at }));
  }
  const docs = changed.map(item => ({ ...item, missingFromUniplus: false, syncedAt: at, source }));
  const writes = [...docs, ...missing];
  if (writes.length) {
    await store.bulkSet(C.products, writes);
    const touched = new Map();
    for (const doc of writes) {
      const n = shardOf(doc.id);
      const list = shards.get(n);
      list[doc.id] = { ...list[doc.id], ...doc };
      touched.set(n, list);
    }
    await writeShards(touched);
    invalidateProductCache();
    await touchCatalogProducts(writes);
    // Um marketplace fora do ar (ou o banco, aqui) não pode derrubar a sincronização do estoque.
    await touchShopeeProducts(writes).catch(error => console.error('[shopee] estoque:', error.message));
    await mercadoLivreSync.touchProducts(writes).catch(error => console.error('[mercadolivre] estoque:', error.message));
  }
  return { received: items.length, written: docs.length, missing: missing.length, at, mode };
}

// Estado da integração: grava no máximo a cada 5 min (ou quando algo muda), para poupar escritas.
let lastStateAt = 0;
export async function recordUniplusHeartbeat(result, { force = false } = {}) {
  if (!force && !result.written && !result.missing && Date.now() - lastStateAt < 5 * 60_000) return;
  lastStateAt = Date.now();
  await setIntegrationState('uniplus', {
    status: 'connected', lastSyncAt: result.at, lastError: '',
    ...(result.mode === 'full' ? { itemCount: result.received, missingCount: result.missing } : {})
  });
}

// Sincronização dentro do servidor local: só manda ao banco o que mudou desde a última leitura;
// a cada UNIPLUS_FULL_SYNC_HOURS faz a conferência completa (inclui produtos que sumiram).
let running = false;
let lastSeen = new Map();
let lastFullAt = 0;
export async function syncUniplusOnce({ full = false } = {}) {
  if (running) return { skipped: true };
  running = true;
  try {
    const items = await fetchUniplusCatalog();
    const doFull = full || !lastFullAt || Date.now() - lastFullAt > config.uniplus.fullSyncHours * 3600_000;
    const result = doFull ? await saveCatalog(items, { mode: 'full' }) : await saveCatalog(diffCatalog(lastSeen, items), { mode: 'partial' });
    if (doFull) { lastFullAt = Date.now(); result.received = items.length; }
    lastSeen = new Map(items.map(i => [i.id, productKey(i)]));
    await recordUniplusHeartbeat(result, { force: doFull });
    return result;
  } catch (error) {
    await setIntegrationState('uniplus', { status: 'error', lastError: error.message, lastErrorAt: new Date().toISOString() });
    throw error;
  } finally {
    running = false;
  }
}

export function startUniplusLoop(log = console) {
  if (!config.uniplus.apiUrl) {
    log.info?.('[uniplus] UNIPLUS_API_URL vazia — sincronização desligada.');
    return () => {};
  }
  const tick = () => syncUniplusOnce()
    .then(r => !r.skipped && (r.written || r.missing || r.mode === 'full') && log.info?.(`[uniplus] ${r.mode === 'full' ? 'conferência completa' : 'atualização'}: ${r.written} produto(s) alterado(s), ${r.missing} ausente(s).`))
    .catch(error => log.error?.('[uniplus] falha na sincronização:', error.message));
  tick();
  const timer = setInterval(tick, config.uniplus.syncSeconds * 1000);
  return () => clearInterval(timer);
}
