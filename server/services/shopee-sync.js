// Preço, estoque e "pausado" dos anúncios que o portal cuida na Shopee (regras em market-sync.js).
import { createMarketSync } from './market-sync.js';
import { shopCall, linkedShopId } from '../integrations/shopee.js';

export const shopeeSync = createMarketSync({ channel: 'shopee', doc: 'shopeeSync', linked: linkedShopId, maxStock: 999_999, send });

async function send(entry, sent) {
  const item_id = Number(entry.itemId);
  const call = async (path, body, part) => {
    const { failure_list: failures = [] } = await shopCall(path, { method: 'POST', body });
    if (failures?.length) throw new Error(`A Shopee não aceitou: ${failures[0].failed_reason || 'sem explicação'}`);
    sent(part);
  };
  if (entry.hidden) return call('/api/v2/product/unlist_item', { item_list: [{ item_id, unlist: true }] }, { sentHidden: true });
  // Estoque e preço antes de voltar a aparecer: nunca à venda com valor velho.
  if (entry.stock !== entry.sentStock) await call('/api/v2/product/update_stock', { item_id, stock_list: [{ model_id: 0, seller_stock: [{ stock: entry.stock }] }] }, { sentStock: entry.stock });
  if (entry.price !== entry.sentPrice) await call('/api/v2/product/update_price', { item_id, price_list: [{ model_id: 0, original_price: entry.price }] }, { sentPrice: entry.price });
  if (entry.sentHidden) await call('/api/v2/product/unlist_item', { item_list: [{ item_id, unlist: false }] }, { sentHidden: false });
}

export const { isAuto, trackItem, hideItem, entryOf, wantedFor, pushPending, pushInBackground, reconcile } = shopeeSync;
export const touchShopeeProducts = shopeeSync.touchProducts;
