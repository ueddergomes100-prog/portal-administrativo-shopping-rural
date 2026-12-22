// Catálogo espelhado do UniPlus (somente leitura no portal).
import { getStore, C } from '../store/index.js';
import { notFound } from '../http.js';
import { allShardProducts } from './product-shards.js';

// Cache curto em memória; e a lista vem das fatias (poucas leituras), nunca da coleção inteira.
let cache = { at: 0, items: null };
const TTL = 60_000;

export function invalidateProductCache() {
  cache = { at: 0, items: null };
}

async function allProducts() {
  if (cache.items && Date.now() - cache.at < TTL) return cache.items;
  const items = await allShardProducts();
  cache = { at: Date.now(), items };
  return items;
}

// Preço de agora no UniPlus de alguns códigos: { código: preço }.
export async function pricesOf(skus) {
  const wanted = new Set(skus.map(String));
  return wanted.size ? Object.fromEntries((await allProducts()).filter(p => wanted.has(String(p.sku)) && p.basePrice > 0).map(p => [String(p.sku), p.basePrice])) : {};
}

// Custo de compra só aparece para dono e gerente.
export const seesCost = user => ['owner', 'manager'].includes(user?.role);
export function forUser(product, user) {
  if (!product || seesCost(user)) return product;
  const { cost, ...rest } = product;
  // O custo das embalagens (caixa etc.) também é só de dono/gerente.
  if (Array.isArray(rest.packages)) rest.packages = rest.packages.map(({ cost: _cost, ...pack }) => pack);
  return rest;
}

const normalize = value => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
// Alguns cadastros antigos do UniPlus têm "AAAA", "AAAAA" etc. como grupo. Eles
// continuam nos produtos, mas não poluem a lista de categorias escolhida pela equipe.
const isPlaceholderCategory = category => /^a+$/i.test(String(category ?? '').trim());
// Aceita tanto espaço quanto "+" entre palavras: "Racao+quatree+20kg" encontra
// "Ração Quatree 20 kg", mesmo se existirem outras palavras no nome do produto.
const searchTerms = value => normalize(value).split(/[+\s]+/).filter(Boolean);

// Situação na fila (por produto) para mostrar na lista do catálogo.
async function queueIndex() {
  const queue = await getStore().list(C.queue);
  const index = new Map();
  for (const item of queue) if (item.stage !== 'archived') index.set(item.productId, { id: item.id, stage: item.stage });
  return index;
}

export async function listProducts({ search = '', filter = '', category = '', page = 1, pageSize = 25 } = {}, user = null) {
  const items = await allProducts();
  const queue = await queueIndex();
  const terms = searchTerms(search);
  const filtered = items.filter(p => {
    // "20 kg" e "20kg" são a mesma busca para quem está procurando um produto.
    const searchable = normalize(`${p.sku} ${p.name} ${p.category}`).replace(/(\d)\s+(kg|g|mg|ml|l)\b/g, '$1$2');
    // Também sem espaços: "nexg" acha "NEX GARD", "nexgard" acha "Nex Gard".
    const compact = searchable.replace(/\s+/g, '');
    if (terms.length && !terms.every(term => searchable.includes(term) || compact.includes(term))) return false;
    if (category && p.category !== category) return false;
    const inQueue = queue.get(p.id);
    if (filter === 'in_stock' && p.stock <= 0) return false;
    if (filter === 'stockout' && p.stock > 0) return false;
    if (filter === 'not_selected' && inQueue) return false;
    if (filter === 'in_queue' && !inQueue) return false;
    if (filter === 'missing' && !p.missingFromUniplus) return false;
    return true;
  }).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));

  const size = Math.min(100, Math.max(1, Number(pageSize) || 25));
  const totalPages = Math.max(1, Math.ceil(filtered.length / size));
  const current = Math.min(totalPages, Math.max(1, Number(page) || 1));
  const lastSync = items.reduce((latest, p) => (p.syncedAt > latest ? p.syncedAt : latest), '');
  return {
    total: items.length,
    filteredTotal: filtered.length,
    page: current,
    pageSize: size,
    totalPages,
    lastSyncAt: lastSync || null,
    categories: [...new Set(items.map(p => p.category).filter(category => !isPlaceholderCategory(category)))].sort((a, b) => a.localeCompare(b, 'pt-BR')),
    summary: {
      stockout: items.filter(p => p.stock <= 0).length,
      inQueue: queue.size,
      missing: items.filter(p => p.missingFromUniplus).length
    },
    data: filtered.slice((current - 1) * size, current * size).map(p => ({ ...forUser(p, user), queue: queue.get(p.id) || null }))
  };
}

export async function getProduct(id) {
  const product = await getStore().get(C.products, id);
  if (!product) throw notFound('Produto não encontrado. Ele pode ter saído do sistema da loja.');
  return product;
}
