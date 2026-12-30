// Preço, estoque e "pausado" dos anúncios que o portal cuida no Mercado Livre (regras em market-sync.js), e a
// situação deles lá: o Mercado Livre pode pausar, pedir correção ou encerrar um anúncio por conta própria.
import { getStore, C } from '../store/index.js';
import { createMarketSync } from './market-sync.js';
import { sellerCall, linkedSellerId } from '../integrations/mercadolivre.js';

export const mercadoLivreSync = createMarketSync({
  channel: 'mercadolivre', doc: 'mercadolivreSync', linked: linkedSellerId, maxStock: 99_999,
  // Estoque 0 já pausa o anúncio lá, e ele volta sozinho quando chega mercadoria.
  sleepsAtZero: true, send
});

async function send(entry, sent) {
  const put = body => sellerCall(`/items/${encodeURIComponent(entry.itemId)}`, { method: 'PUT', body });
  if (entry.hidden) {
    await put({ status: 'paused' }).catch(async error => {
      // Já fora do ar lá (encerrado ou apagado): não há o que pausar.
      if (error.offline) throw error;
      const found = await sellerCall(`/items/${encodeURIComponent(entry.itemId)}`).catch(e => { if (e.code === 'http_404') return { status: 'closed' }; throw e; });
      if (found.status === 'active') throw error;
    });
    return sent({ sentHidden: true });
  }
  // Estoque e preço antes de voltar a aparecer: nunca à venda com valor velho.
  if (entry.stock !== entry.sentStock) { await put({ available_quantity: entry.stock }); sent({ sentStock: entry.stock }); }
  if (entry.price !== entry.sentPrice) { await put({ price: entry.price }); sent({ sentPrice: entry.price }); }
  if (entry.sentHidden && entry.stock > 0) { await put({ status: 'active' }); sent({ sentHidden: false }); }
}

// O que a equipe precisa saber sobre a situação do anúncio lá. Vazio: está tudo normal.
export function statusProblem({ status, sub_status: sub = [] } = {}) {
  const has = name => (sub || []).includes(name);
  if (status === 'closed') return 'O Mercado Livre encerrou este anúncio. Veja o motivo no painel de lá e, se puder, toque em “Tirar do Mercado Livre” e coloque à venda de novo.';
  if (has('waiting_for_patch') || has('warning') || status === 'inactive') return 'O Mercado Livre pediu uma correção neste anúncio. Abra o painel de lá, em Anúncios, para ver o que é.';
  if (has('forbidden') || has('suspended')) return 'O Mercado Livre não permite este anúncio. Veja o motivo no painel de lá.';
  if (has('pending_documentation')) return 'O Mercado Livre pediu um documento para liberar este anúncio. Veja no painel de lá.';
  if (status === 'under_review') return 'O Mercado Livre está conferindo este anúncio. Costuma liberar sozinho.';
  if (status === 'payment_required') return 'O Mercado Livre segurou este anúncio por causa de um pagamento em aberto na conta da loja.';
  if (status === 'paused' && has('paused_by_seller')) return 'Este anúncio está pausado no painel do Mercado Livre. Para voltar a vender, ative lá.';
  return '';
}

// Confere a situação de todos (20 por chamada) e só regrava o cartão de quem mudou.
export async function checkStatuses() {
  if (!(await linkedSellerId())) return;
  const live = Object.entries(await mercadoLivreSync.readEntries()).filter(([, e]) => e.itemId && !e.hidden);
  for (let i = 0; i < live.length; i += 20) {
    const group = live.slice(i, i + 20);
    const answers = await sellerCall('/items/bulk', { query: { ids: group.map(([, e]) => e.itemId).join(','), attributes: 'body.id,body.status,body.sub_status' } });
    const byId = new Map((answers || []).filter(a => a.status_code === 200 && a.body).map(a => [String(a.body.id || a.id), a.body]));
    const patch = {};
    for (const [id, entry] of group) {
      const found = byId.get(String(entry.itemId));
      if (!found) continue;
      const problem = statusProblem(found);
      if (problem === (entry.problem || '')) continue;
      patch[id] = { problem };
      await getStore().merge(C.queue, id, { listings: { mercadolivre: { statusError: problem } } });
    }
    if (Object.keys(patch).length) await mercadoLivreSync.mergeEntries(patch);
  }
}
