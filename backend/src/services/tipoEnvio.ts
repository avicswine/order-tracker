import type { PendenciaTipo, TipoEnvio } from '@prisma/client'

// Classificação das notas pelo nome da natureza da operação no Bling (decisão do José, 29/11/2026, a partir das
// naturezas usadas por AVIC, AGRO e EQUI desde 01/01/2026). É o ÚNICO lugar com essa regra.
//
// Entrada (tipo 0) — só entram no painel as devoluções; compras, estornos e bonificação de fornecedor ficam fora:
//   "Remessa de mercadoria para conserto - entrada"  → DEVOLUCAO (cliente CPF: nota nossa; CNPJ: nota do cliente)
//   "Devolução de venda"                              → DEVOLUCAO (só com transportadora que não é o Mercado Livre:
//                                                        a devolução automática do ML não tem coleta — bling.ts)
// Saída (tipo 1):
//   "Retorno de (Remessa de) mercadoria (enviada) para conserto", "Remessa em Bonificação", "Saída em bonificação",
//   "Outras saídas", "Remessa em Garantia"            → ENVIO_CLIENTE
//   "Remessa de mercadoria para conserto" (vai ao fabricante) → fica fora do painel
//   o resto (vendas)                                  → VENDA

const sem = (s: string) => s.toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '')

/** null = a nota não entra no painel */
export function classificarNota(tipoNota: 0 | 1, natureza: string | null | undefined): TipoEnvio | null {
  const n = sem(natureza ?? '')
  if (tipoNota === 0) {
    // "Retorno de remessa para conserto" na entrada é o fabricante devolvendo, não o cliente
    if (/RETORNO/.test(n)) return null
    if (/REMESSA .*CONSERTO/.test(n) || /DEVOLUCAO DE VENDA/.test(n)) return 'DEVOLUCAO'
    return null
  }
  if (/RETORNO .*CONSERTO/.test(n)) return 'ENVIO_CLIENTE'
  if (/REMESSA .*CONSERTO/.test(n)) return null
  if (/BONIFICACAO|OUTRAS SAIDAS|REMESSA EM GARANTIA/.test(n)) return 'ENVIO_CLIENTE'
  return 'VENDA'
}

/**
 * Que tipos de pendência de pós-venda uma nota (não venda) atende — usado para ligá-la sozinha à pendência do cliente:
 *   remessa para conserto (ida) e retorno de conserto (volta) → DEFEITO ou ITEM_TROCADO (no item trocado o errado
 *                                                               volta como "conserto" e o certo vai como "retorno" —
 *                                                               José, 29/11/2026)
 *   remessa em garantia                                       → DEFEITO
 *   devolução de venda                                        → DEVOLUCAO
 *   bonificação e outras saídas (item que faltou)             → ITEM_FALTANTE
 * Nota de conserto ou devolução também resolve uma reclamação do Mercado Livre (RECLAMACAO_ML): ex.: devolução de
 * ventilador vendido pelo ML que precisa de coleta por transportadora (José, 29/11/2026).
 */
export function tiposDePendenciaDaNota(tipoEnvio: TipoEnvio, natureza: string | null | undefined): PendenciaTipo[] {
  const n = sem(natureza ?? '')
  if (/CONSERTO/.test(n) && tipoEnvio !== 'VENDA') return ['DEFEITO', 'ITEM_TROCADO', 'RECLAMACAO_ML']
  if (tipoEnvio === 'DEVOLUCAO') return ['DEVOLUCAO', 'RECLAMACAO_ML']
  if (tipoEnvio === 'ENVIO_CLIENTE') return /GARANTIA/.test(n) ? ['DEFEITO'] : ['ITEM_FALTANTE']
  return []
}
