// Preço, estoque e "pausado" dos anúncios que o portal cuida na Shopee.
//
// Um documento só (`integrations/shopeeSync`) guarda, por anúncio, como ele DEVE estar (price, stock,
// hidden) e como foi mandado pela última vez (sentPrice, sentStock, sentHidden). Quem muda algo grava
// o "deve estar"; a rodada manda o que estiver diferente. Se a Shopee falhar, a diferença continua lá
// e a próxima rodada tenta de novo. Custo: 1 leitura por mudança, sem reler a fila (cota do Firestore).
import { getStore, C } from '../store/index.js';
import { inBackground } from '../background.js';
import { shopCall, linkedShopId } from '../integrations/shopee.js';

const DOC = 'shopeeSync';
const MAX_STOCK = 999_999;
const RETRY_MS = 5 * 60_000;

const readEntries = async () => (await getStore().get(C.integrations, DOC))?.items || {};
// Junta campo a campo: duas tarefas ao mesmo tempo não apagam o que a outra gravou.
const mergeEntries = items => getStore().merge(C.integrations, DOC, { items });

const stockFor = (product, factor) => (!product || product.missingFromUniplus ? 0
  : Math.min(MAX_STOCK, Math.max(0, Math.floor((Number(product.stock) || 0) / (factor || 1)))));

// Como o anúncio deve estar na Shopee: preço do lugar de venda e estoque na unidade em que é vendido.
export function wantedFor(item, product) {
  const factor = item.sellAs?.factor || 1;
  return { price: (item.channels || []).find(c => c.id === 'shopee')?.price ?? 0, stock: stockFor(product, factor), factor };
}

// À venda na Shopee e cuidado pelo portal (o registrado à mão não tem `auto`).
export const isAuto = item => item?.listings?.shopee?.status === 'done' && item.listings.shopee.auto === true;

// Passa a cuidar do anúncio, ou atualiza preço/variação dele. `known`: o que a Shopee já tem.
export function trackItem(item, product, known = {}) {
  return mergeEntries({ [item.id]: { productId: item.productId, ...wantedFor(item, product), hidden: false, errorAt: null, ...known } });
}
export const hideItem = id => mergeEntries({ [id]: { hidden: true, errorAt: null } });
export const entryOf = async id => (await readEntries())[id] || null;

// Depois da sincronização do UniPlus. `products`: [{ id, stock?, missingFromUniplus? }].
export async function touchShopeeProducts(products) {
  if (!products.length || !(await linkedShopId())) return;
  const changed = new Map(products.map(p => [p.id, p]));
  const patch = {};
  for (const [id, entry] of Object.entries(await readEntries())) {
    const product = changed.get(entry.productId);
    if (!product) continue;
    const stock = stockFor(product, entry.factor);
    if (stock !== entry.stock) patch[id] = { stock };
  }
  if (!Object.keys(patch).length) return;
  await mergeEntries(patch);
  pushInBackground();
}

async function pushEntry(entry) {
  const item_id = Number(entry.itemId);
  const done = {};
  const call = async (path, body, sent) => {
    const { failure_list: failures = [] } = await shopCall(path, { method: 'POST', body });
    if (failures?.length) throw new Error(`A Shopee não aceitou: ${failures[0].failed_reason || 'sem explicação'}`);
    Object.assign(done, sent);
  };
  try {
    if (entry.hidden) {
      await call('/api/v2/product/unlist_item', { item_list: [{ item_id, unlist: true }] }, { sentHidden: true });
    } else {
      // Estoque e preço antes de voltar a aparecer: nunca à venda com valor velho.
      if (entry.stock !== entry.sentStock) await call('/api/v2/product/update_stock', { item_id, stock_list: [{ model_id: 0, seller_stock: [{ stock: entry.stock }] }] }, { sentStock: entry.stock });
      if (entry.price !== entry.sentPrice) await call('/api/v2/product/update_price', { item_id, price_list: [{ model_id: 0, original_price: entry.price }] }, { sentPrice: entry.price });
      if (entry.sentHidden) await call('/api/v2/product/unlist_item', { item_list: [{ item_id, unlist: false }] }, { sentHidden: false });
    }
    return { ...done, error: '', errorAt: null };
  } catch (error) {
    return { ...done, error: error.message, errorAt: new Date().toISOString() };
  }
}

const differs = e => !!e.itemId && (e.hidden ? !e.sentHidden : e.stock !== e.sentStock || e.price !== e.sentPrice || !!e.sentHidden);
const waiting = e => !!e.errorAt && Date.now() - Date.parse(e.errorAt) < RETRY_MS;

async function pushRound(retryNow) {
  const total = { sent: 0, failed: 0 };
  if (!(await linkedShopId())) return total;
  const todo = Object.entries(await readEntries()).filter(([, e]) => differs(e) && (retryNow || !waiting(e)));
  for (let i = 0; i < todo.length; i += 4) { // 4 anúncios de cada vez
    const group = todo.slice(i, i + 4);
    const results = await Promise.all(group.map(([, e]) => pushEntry(e)));
    await mergeEntries(Object.fromEntries(group.map(([id], k) => [id, results[k]])));
    for (const [k, [id, entry]] of group.entries()) {
      const { error } = results[k];
      total[error ? 'failed' : 'sent']++;
      // O cartão do anúncio só é regravado quando o aviso de erro aparece, muda ou some.
      if ((entry.error || '') !== error) await getStore().merge(C.queue, id, { listings: { shopee: { syncError: error } } });
    }
  }
  return total;
}

// Manda tudo o que está diferente. Uma rodada de cada vez: quem chama no meio de uma espera a próxima,
// que já enxerga o que acabou de ser gravado.
let queue = Promise.resolve();
export function pushPending({ retryNow = false } = {}) {
  const run = queue.then(() => pushRound(retryNow));
  queue = run.catch(() => {});
  return run;
}
export const pushInBackground = () => inBackground('shopee-estoque', () => pushPending());

// Conferência completa (1x por dia e no botão "Atualizar agora"): refaz o "deve estar" a partir dos
// anúncios e produtos, para corrigir qualquer mudança que tenha escapado.
export async function reconcile() {
  const store = getStore();
  const entries = await readEntries();
  const items = (await store.list(C.queue)).filter(i => isAuto(i) && entries[i.id]);
  const products = await Promise.all(items.map(i => store.get(C.products, i.productId)));
  const patch = {};
  items.forEach((item, k) => {
    const want = wantedFor(item, products[k]);
    if (Object.keys(want).some(key => want[key] !== entries[item.id][key])) patch[item.id] = want;
  });
  if (Object.keys(patch).length) await mergeEntries(patch);
  return pushPending({ retryNow: true });
}
