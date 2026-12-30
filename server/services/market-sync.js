// Preço, estoque e "pausado" dos anúncios que o portal cuida num marketplace (Shopee, Mercado Livre).
//
// Um documento só por lugar (`integrations/<doc>`) guarda, por anúncio, como ele DEVE estar (price, stock,
// hidden) e como foi mandado pela última vez (sentPrice, sentStock, sentHidden). Quem muda algo grava
// o "deve estar"; a rodada manda o que estiver diferente. Se o marketplace falhar, a diferença continua lá
// e a próxima rodada tenta de novo. Custo: 1 leitura por mudança, sem reler a fila (cota do Firestore).
//
// channel: id do lugar de venda; linked(): a loja está ligada?; maxStock: maior estoque aceito;
// send(entry, sent): manda o que está diferente e chama sent({...}) a cada parte aceita;
// sleepsAtZero: sem estoque o anúncio não volta a aparecer (espera chegar mercadoria).
import { getStore, C } from '../store/index.js';
import { inBackground } from '../background.js';

const RETRY_MS = 5 * 60_000;

export function createMarketSync({ channel, doc, linked, send, maxStock, sleepsAtZero = false }) {
  const readEntries = async () => (await getStore().get(C.integrations, doc))?.items || {};
  // Junta campo a campo: duas tarefas ao mesmo tempo não apagam o que a outra gravou.
  const mergeEntries = items => getStore().merge(C.integrations, doc, { items });

  const stockFor = (product, factor) => (!product || product.missingFromUniplus ? 0
    : Math.min(maxStock, Math.max(0, Math.floor((Number(product.stock) || 0) / (factor || 1)))));

  // Como o anúncio deve estar lá: preço do lugar de venda e estoque na unidade em que é vendido.
  function wantedFor(item, product) {
    const factor = item.sellAs?.factor || 1;
    return { price: (item.channels || []).find(c => c.id === channel)?.price ?? 0, stock: stockFor(product, factor), factor };
  }

  // À venda lá e cuidado pelo portal (o registrado à mão não tem `auto`).
  const isAuto = item => item?.listings?.[channel]?.status === 'done' && item.listings[channel].auto === true;

  // Passa a cuidar do anúncio, ou atualiza preço/variação dele. `known`: o que o marketplace já tem.
  const trackItem = (item, product, known = {}) => mergeEntries({ [item.id]: { productId: item.productId, ...wantedFor(item, product), hidden: false, errorAt: null, ...known } });
  const hideItem = id => mergeEntries({ [id]: { hidden: true, errorAt: null } });
  const entryOf = async id => (await readEntries())[id] || null;

  // Depois da sincronização do UniPlus. `products`: [{ id, stock?, missingFromUniplus? }].
  async function touchProducts(products) {
    if (!products.length || !(await linked())) return;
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
    const done = {};
    try {
      await send(entry, part => Object.assign(done, part));
      return { ...done, error: '', errorAt: null };
    } catch (error) {
      return { ...done, error: error.message, errorAt: new Date().toISOString() };
    }
  }

  const wakes = e => !!e.sentHidden && (!sleepsAtZero || e.stock > 0);
  const differs = e => !!e.itemId && (e.hidden ? !e.sentHidden : e.stock !== e.sentStock || e.price !== e.sentPrice || wakes(e));
  const waiting = e => !!e.errorAt && Date.now() - Date.parse(e.errorAt) < RETRY_MS;

  async function pushRound(retryNow) {
    const total = { sent: 0, failed: 0 };
    if (!(await linked())) return total;
    const all = Object.entries(await readEntries());
    // Recusado antes, mas voltou a ser o que já está lá: não há o que mandar, só tirar o aviso.
    const settled = all.filter(([, e]) => e.error && !differs(e)).map(([id]) => id);
    if (settled.length) {
      await mergeEntries(Object.fromEntries(settled.map(id => [id, { error: '', errorAt: null }])));
      for (const id of settled) await getStore().merge(C.queue, id, { listings: { [channel]: { syncError: '' } } });
    }
    const todo = all.filter(([, e]) => differs(e) && (retryNow || !waiting(e)));
    for (let i = 0; i < todo.length; i += 4) { // 4 anúncios de cada vez
      const group = todo.slice(i, i + 4);
      const results = await Promise.all(group.map(([, e]) => pushEntry(e)));
      await mergeEntries(Object.fromEntries(group.map(([id], k) => [id, results[k]])));
      for (const [k, [id, entry]] of group.entries()) {
        const { error } = results[k];
        total[error ? 'failed' : 'sent']++;
        // O cartão do anúncio só é regravado quando o aviso de erro aparece, muda ou some.
        if ((entry.error || '') !== error) await getStore().merge(C.queue, id, { listings: { [channel]: { syncError: error } } });
      }
    }
    return total;
  }

  // Manda tudo o que está diferente. Uma rodada de cada vez: quem chama no meio de uma espera a próxima,
  // que já enxerga o que acabou de ser gravado.
  let queue = Promise.resolve();
  function pushPending({ retryNow = false } = {}) {
    const run = queue.then(() => pushRound(retryNow));
    queue = run.catch(() => {});
    return run;
  }
  const pushInBackground = () => inBackground(`${channel}-estoque`, () => pushPending());

  // Conferência completa (1x por dia e no botão "Atualizar agora"): refaz o "deve estar" a partir dos
  // anúncios e produtos, para corrigir qualquer mudança que tenha escapado.
  async function reconcile() {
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

  return { readEntries, mergeEntries, wantedFor, isAuto, trackItem, hideItem, entryOf, touchProducts, pushPending, pushInBackground, reconcile };
}
