// Liga a pendência de pós-venda (aberta no cmvsync ou na tela Pendências) às notas emitidas para resolvê-la:
// remessa para conserto, retorno de conserto, bonificação, devolução de venda. A ligação é pelo CPF/CNPJ do cliente
// e pelo tipo (tiposDePendenciaDaNota). Pedido do José, 29/11/2026.
import { prisma } from '../lib/prisma'
import type { OrderStatus, PendenciaStatus, TipoEnvio } from '@prisma/client'
import { tiposDePendenciaDaNota } from './tipoEnvio'

/** ao abrir a pendência, notas do cliente emitidas até estes dias antes também são ligadas */
const DIAS_NOTA_ANTES_DA_PENDENCIA = 15

const digitos = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '')

/** a tabela de pedidos guarda o CNPJ da empresa às vezes formatado, às vezes só com dígitos */
function cnpjVariantes(cnpj: string): string[] {
  const d = digitos(cnpj)
  if (d.length !== 14) return [d]
  return [d, `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`]
}

/** nota nova de devolução/envio ao cliente: liga à pendência aberta mais antiga do mesmo cliente, empresa e tipo */
export async function ligarNotaAPendencia(order: {
  id: string; orderNumber: string; tipoEnvio: TipoEnvio; naturezaOperacao: string | null
  recipientCnpj: string | null; senderCnpj: string | null
}): Promise<void> {
  const tipos = tiposDePendenciaDaNota(order.tipoEnvio, order.naturezaOperacao)
  const documento = digitos(order.recipientCnpj)
  if (tipos.length === 0 || !documento || !order.senderCnpj) return
  const pendencia = await prisma.pendencia.findFirst({
    where: { status: { not: 'RESOLVIDA' }, clienteDocumento: documento, senderCnpj: digitos(order.senderCnpj), tipo: { in: tipos } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, tipo: true },
  })
  if (!pendencia) return
  await prisma.order.update({ where: { id: order.id }, data: { pendenciaId: pendencia.id } })
  console.log(`[Pendencias] ${order.orderNumber} ligada à pendência ${pendencia.id} (${pendencia.tipo})`)
}

/** pendência nova: liga as notas do cliente emitidas pouco antes (a nota às vezes sai antes de a pendência ser aberta) */
export async function ligarNotasRecentes(pendencia: {
  id: string; tipo: string; clienteDocumento: string | null; senderCnpj: string | null
}): Promise<number> {
  if (!pendencia.clienteDocumento || !pendencia.senderCnpj) return 0
  const desde = new Date(Date.now() - DIAS_NOTA_ANTES_DA_PENDENCIA * 86400000)
  const candidatas = await prisma.order.findMany({
    where: {
      pendenciaId: null,
      tipoEnvio: { in: ['DEVOLUCAO', 'ENVIO_CLIENTE'] },
      recipientCnpj: pendencia.clienteDocumento,
      senderCnpj: { in: cnpjVariantes(pendencia.senderCnpj) },
      nfIssuedAt: { gte: desde },
    },
    select: { id: true, tipoEnvio: true, naturezaOperacao: true },
  })
  const ids = candidatas
    .filter((o) => (tiposDePendenciaDaNota(o.tipoEnvio, o.naturezaOperacao) as string[]).includes(pendencia.tipo))
    .map((o) => o.id)
  if (ids.length === 0) return 0
  await prisma.order.updateMany({ where: { id: { in: ids } }, data: { pendenciaId: pendencia.id } })
  return ids.length
}

/**
 * Situação da pendência em uma frase, a mesma no painel e no cmvsync:
 * Criada → Em análise — nome → NF emitida — NF x → Coletado / em trânsito → Recebido/Entregue → Resolvida.
 * Com mais de uma nota (ida e volta do conserto), vale a mais recente.
 */
export function situacaoDaPendencia(p: {
  status: PendenciaStatus; responsavel: string | null
  envios: { nfNumber: string | null; status: OrderStatus; tipoEnvio: TipoEnvio; nfIssuedAt: Date | null }[]
}): string {
  if (p.status === 'RESOLVIDA') return 'Resolvida'
  const ultima = [...p.envios].sort((a, b) => (b.nfIssuedAt?.getTime() ?? 0) - (a.nfIssuedAt?.getTime() ?? 0))[0]
  if (ultima) {
    const nf = `NF ${String(parseInt(ultima.nfNumber ?? '', 10) || ultima.nfNumber || '?')}`
    const volta = ultima.tipoEnvio === 'DEVOLUCAO'   // produto vindo do cliente
    if (ultima.status === 'DELIVERED') return `${volta ? 'Recebido' : 'Entregue'} — ${nf}`
    if (ultima.status === 'IN_TRANSIT') return `${volta ? 'Coletado / em trânsito' : 'Em trânsito'} — ${nf}`
    if (ultima.status === 'CANCELLED') return `Nota cancelada — ${nf}`
    return `NF emitida — ${nf}`
  }
  if (p.status === 'EM_TRATAMENTO' || p.responsavel) return p.responsavel ? `Em análise — ${p.responsavel}` : 'Em análise'
  return 'Criada'
}
