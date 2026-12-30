// Shopee e Mercado Livre com a mesma cara para a fila (queue.js): cada um diz se a conta está ligada, monta a
// tela, confere as escolhas, cria, atualiza e cuida do preço e do estoque. As regras de cada um ficam em
// <lugar>-listing.js e <lugar>-sync.js; as escolhas da pessoa, em item[<id>].
import { MARKETS } from '../../public/shared/domain.js';
import { linkedShopId } from '../integrations/shopee.js';
import { linkedSellerId } from '../integrations/mercadolivre.js';
import * as shopee from './shopee-listing.js';
import * as mercadolivre from './mercadolivre-listing.js';
import { shopeeSync } from './shopee-sync.js';
import { mercadoLivreSync } from './mercadolivre-sync.js';

const compact = object => Object.fromEntries(Object.entries(object).filter(([, v]) => v));

// remember(choices): o que vale para os próximos anúncios, guardado em `integrations/<id>`.
// settle(item, choices, itemId): o que falta mandar depois de criar; se falhar, o anúncio continua no ar.
export const MARKET_SERVICES = {
  shopee: {
    id: 'shopee', ...MARKETS.shopee, linked: linkedShopId, sync: shopeeSync, ...shopee, itemUrl: shopee.shopeeItemUrl,
    // CFOP, CSOSN e origem costumam ser iguais para a loja toda: vêm os do último anúncio.
    listingForm: async (item, { categoryId, state } = {}) => {
      const form = await shopee.listingForm(item, { categoryId });
      return { ...form, tax: { ...(state?.taxDefaults || {}), ...form.tax } };
    },
    remember: ({ tax: { same_state_cfop, diff_state_cfop, csosn, origin } }) => (same_state_cfop ? { taxDefaults: compact({ same_state_cfop, diff_state_cfop, csosn, origin }) } : null)
  },
  mercadolivre: {
    id: 'mercadolivre', ...MARKETS.mercadolivre, linked: linkedSellerId, sync: mercadoLivreSync, ...mercadolivre,
    listingForm: (item, { categoryId, state } = {}) => mercadolivre.listingForm(item, { categoryId, listingType: state?.listingType }),
    readChoices: (item, input, { pick, state } = {}) => mercadolivre.readChoices(item, input, { pick, listingType: state?.listingType }),
    remember: ({ listingType }) => ({ listingType }),
    settle: mercadolivre.sendDescription
  }
};

// Ids dos lugares com a conta ligada.
export async function linkedMarkets() {
  const ids = Object.keys(MARKET_SERVICES);
  const linked = await Promise.all(ids.map(id => MARKET_SERVICES[id].linked()));
  return ids.filter((_, i) => linked[i]);
}

// Lugares em que o portal cuida deste anúncio.
export const autoMarkets = item => Object.values(MARKET_SERVICES).filter(m => m.sync.isAuto(item));
