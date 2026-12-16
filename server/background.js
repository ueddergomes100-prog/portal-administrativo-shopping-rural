// Tarefa que continua depois de a tela já ter respondido (na Vercel, waitUntil mantém a função viva).
// Roda num contexto próprio de "telas ao vivo": o que mudar aqui avisa as telas abertas no fim.
import { waitUntil } from '@vercel/functions';
import { withLive, flushLive } from './live.js';

export function inBackground(label, fn) {
  const task = withLive(async () => {
    try {
      return await fn();
    } catch (error) {
      console.error(`[${label}] não terminou:`, error.message);
      return null;
    } finally {
      await flushLive();
    }
  });
  try { waitUntil(task); } catch { /* fora da Vercel: a promessa segue sozinha */ }
  return task;
}
