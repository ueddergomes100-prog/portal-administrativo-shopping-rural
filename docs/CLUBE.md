# Clube Shopping Rural (fidelidade)

App dos clientes: `C:\Projetos\Clube Shopping Rural` (iPhone, Android e navegador). O portal guarda e decide tudo;
o app só mostra. O UniPlus é **só lido**. Leitura das vendas: `docs/CLUBE_LEITURA_VENDAS.md`.

**Situação em 22/12/2026:** servidor e app prontos e testados com dados de exemplo. **Desligado** até o dono salvar
as regras (`enabled`). Os valores de `DEFAULT_CLUB` são ponto de partida, não decisão da loja. Faltam: consulta das
vendas no conector, janela do caixa, telas do clube no portal, regras do dono e textos legais.

## Peças
- `public/shared/club.js`: contas (CPF, pontos, cashback). Dinheiro em **centavos**.
- `server/services/club.js`: tudo o mais. Saldo só muda dentro de `store.transaction`.
- `tests/club.test.js`.

## Regras
- Pontos = total pago x `pointsPerReal`, arredondado para baixo. Só compras depois do cadastro.
- Preço de sócio = cashback: a pessoa paga normal e a diferença por unidade volta (`offers`, com limite por compra). `group` (`OFFER_GROUPS`) alimenta os filtros do app; sem grupo, a oferta só aparece em Todas.
- Vale: troca de pontos, com compra mínima e validade. Um vale por compra, junto com cashback se quiser.
- Venda repetida não conta de novo; cancelada ou devolvida em parte acerta a diferença.
- CPF de quem não é sócio é descartado, não fica guardado.
- Senha: 8 ou mais; 5 erros bloqueiam por 15 min; esqueceu, o balcão cria uma provisória com documento na mão.
- Apagar a conta remove cadastro, compras e sessões; o registro do caixa fica sem nome.

## Rotas
| Rota | Quem |
|---|---|
| `GET /api/club/config` | pública: regras e ofertas |
| `POST /api/club/signup`, `/login` | pública, com limite de tentativas |
| `GET/PATCH /api/club/me`, `POST /me/password`, `/me/delete`, `/redeem`, `/logout` | sócio (sessão própria) |
| `GET/PUT /api/settings/club` | dono e gerente leem; só o dono muda |
| `POST /api/club/desk/find`, `/use`, `/uses/:id/undo`, `/members/:id/password` | dono e gerente |
| `POST /api/connector/uniplus/sales` | conector |

## Coleções
`settings/club`, `clubMembers` (id = resumo do CPF), `clubSessions`, `clubSales`, `clubUses`. Só o servidor lê.
Não avisam as telas ao vivo (`server/live.js`).

`CLUB_ALLOWED_ORIGINS`: endereço da versão que abre no navegador (os do app instalado já estão liberados).
Demonstração: CPF 529.982.247-25, senha `clube-demo`.
