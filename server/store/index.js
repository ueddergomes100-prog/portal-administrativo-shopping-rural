// Escolhe o armazenamento conforme DATA_BACKEND. Os serviços usam apenas esta interface:
// get, list, create, set, update, remove, bulkSet, merge, count, transaction.
// Toda escrita avisa server/live.js, para as telas abertas se atualizarem sozinhas.
import { config } from '../config.js';
import { createJsonStore } from './json-store.js';
import { createFirestoreStore } from './firestore-store.js';
import { markChanged, registerLiveWriter } from '../live.js';

// Nomes das coleções (iguais no JSON local e no Firestore). Documentados em docs/DADOS.md.
export const C = {
  users: 'users',
  products: 'products',
  queue: 'publicationQueue',
  campaigns: 'campaigns',
  promotions: 'promotions',
  arts: 'artRequests',
  leads: 'leads',
  orders: 'orders',
  integrations: 'integrations',
  metrics: 'metrics',
  settings: 'settings',
  audit: 'audit',
  secrets: 'secrets', // tokens da Shopee, cifrados; só o servidor lê (fechada em firebase/firestore.rules)
  clubMembers: 'clubMembers', // sócios do clube (server/services/club.js); só o servidor lê
  clubSessions: 'clubSessions', // aparelhos em que o sócio está conectado
  clubSales: 'clubSales', // compras de sócios já contadas (impede contar duas vezes)
  clubUses: 'clubUses', // vales e cashback usados no caixa
  clubCheckout: 'clubCheckout', // sócios comprando agora (um documento só, 'now')
  clubDevices: 'clubDevices', // celulares que recebem os avisos do clube
  clubReceipts: 'clubReceipts', // notas lançadas pelo sócio que esqueceu de falar o CPF
  clubCards: 'clubCards', // cartões da Carteira do celular (id = número do cartão)
  clubWallets: 'clubWallets', // iPhones que guardam o cartão e pedem para saber quando ele muda
  pushTokens: 'pushTokens' // aparelhos com avisos ligados (server/services/push.js); só o servidor lê
};

let store = null;

export function getStore() {
  if (store) return store;
  let raw;
  if (config.backend === 'firestore') raw = createFirestoreStore(config);
  else if (config.backend === 'demo') raw = createJsonStore(config);
  else if (config.backend === 'local') {
    if (config.isVercel) throw new Error('DATA_BACKEND=local não funciona na Vercel (sistema de arquivos temporário). Use firestore.');
    raw = createJsonStore(config);
  } else throw new Error(`DATA_BACKEND inválido: "${config.backend}". Use local, firestore ou demo.`);
  // O aviso "algo mudou" (settings/live) é gravado direto, sem contar ele mesmo como mudança.
  registerLiveWriter(data => raw.merge(C.settings, 'live', data));
  store = withChangeMarks(raw);
  return store;
}

// Mesmo store, mas cada escrita que deu certo anota a coleção mexida (server/live.js).
function withChangeMarks(raw) {
  return {
    ...raw,
    async create(collection, data, id) {
      const doc = await (id === undefined ? raw.create(collection, data) : raw.create(collection, data, id));
      markChanged(collection, doc?.id ?? id);
      return doc;
    },
    async set(collection, id, data) {
      const doc = await raw.set(collection, id, data);
      markChanged(collection, id);
      return doc;
    },
    async update(collection, id, patch) {
      const doc = await raw.update(collection, id, patch);
      if (doc) markChanged(collection, id);
      return doc;
    },
    async remove(collection, id) {
      await raw.remove(collection, id);
      markChanged(collection, id);
    },
    async bulkSet(collection, docs) {
      const count = await raw.bulkSet(collection, docs);
      for (const doc of docs) markChanged(collection, doc?.id);
      return count;
    },
    async merge(collection, id, data) {
      const doc = await raw.merge(collection, id, data);
      markChanged(collection, id);
      return doc;
    },
    // Tudo ou nada: `fn` recebe { get, set, remove }. Leia tudo ANTES de gravar (regra do Firestore) e não
    // faça nada além disso dentro dela: em disputa, o Firestore roda `fn` de novo.
    async transaction(fn) {
      let touched = [];
      const result = await raw.transaction(t => {
        touched = [];
        return fn({
          get: t.get,
          set: (collection, id, data) => { touched.push([collection, id]); return t.set(collection, id, data); },
          remove: (collection, id) => { touched.push([collection, id]); return t.remove(collection, id); }
        });
      });
      for (const [collection, id] of touched) markChanged(collection, id);
      return result;
    }
  };
}
