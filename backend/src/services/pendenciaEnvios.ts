// Liga a pendência de pós-venda (aberta no cmvsync ou na tela Pendências) às notas emitidas para resolvê-la:
// remessa para conserto, retorno de conserto, bonificação, devolução de venda. A ligação é pelo CPF/CNPJ do cliente
// e pelo tipo (tiposDePendenciaDaNota). Pedido do José, 29/11/2026.
import { prisma } from '../lib/prisma'
import type { OrderStatus, PendenciaStatus, PendenciaTipo, TipoEnvio } from '@prisma/client'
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

/** tipos de pendência que recebem notas (os que tiposDePendenciaDaNota pode devolver) */
const TIPOS_QUE_RECEBEM_NOTAS: PendenciaTipo[] = ['DEFEITO', 'ITEM_TROCADO', 'ITEM_FALTANTE', 'DEVOLUCAO', 'RECLAMACAO_ML']

/** pendência cuja NF o Bling não achou: só tenta de novo depois disso (não repete a consulta a cada rodada) */
const REPETIR_BUSCA_NF_MS = 24 * 3600_000
const buscaNfTentadaEm = new Map<string, number>()

/**
 * Pendência aberta sem o CPF/CNPJ do cliente (reclamação do ML, que a rotina de reclamações cria sem ele): completa com
 * o da venda no painel, achada pelo pedido do ML ou pela NF; venda fora do painel (Mercado Envios), pela NF no Bling
 * (`documentoNaNf`: o número com e sem zeros, até 2 consultas por pendência a cada 24h). Nenhuma chamada ao ML.
 * Roda no começo de cada sincronização do Bling, antes de as notas novas serem ligadas.
 */
export async function completarDocumentoDasPendencias(
  documentoNaNf: (nf: string, senderCnpj: string) => Promise<string | null>,
): Promise<number> {
  const semDocumento = await prisma.pendencia.findMany({
    where: {
      status: { not: 'RESOLVIDA' }, clienteDocumento: null,
      // só os tipos que recebem notas (atraso e ocorrência não: são do rastreio da própria venda)
      tipo: { in: TIPOS_QUE_RECEBEM_NOTAS },
      OR: [{ orderId: { not: null } }, { mlOrderId: { not: null } }, { nfNumber: { not: null } }],
    },
    select: { id: true, tipo: true, mlOrderId: true, mlPackId: true, nfNumber: true, senderCnpj: true, orderId: true },
  })
  let completadas = 0
  for (const p of semDocumento) {
    try {
      const pedidosMl = [p.mlOrderId, p.mlPackId].filter((v): v is string => !!v)
      const nf = p.nfNumber ? String(parseInt(p.nfNumber, 10)) : null
      // a venda: o pedido já ligado; senão pelo pedido do ML ou pela NF
      const venda = p.orderId
        ? await prisma.order.findUnique({ where: { id: p.orderId }, select: { id: true, recipientCnpj: true } })
        : await prisma.order.findFirst({
          where: {
            tipoEnvio: 'VENDA',
            recipientCnpj: { not: null },
            OR: [
              ...(pedidosMl.length ? [{ mlOrderId: { in: pedidosMl } }] : []),
              ...(nf && p.senderCnpj ? [{ nfNumber: { in: [nf, nf.padStart(6, '0'), p.nfNumber!] }, senderCnpj: { in: cnpjVariantes(p.senderCnpj) } }] : []),
            ],
          },
          select: { id: true, recipientCnpj: true },
        })
      let documento = venda ? digitos(venda.recipientCnpj) : ''
      // NF só com dígitos (texto como "AVIC-NF-009197" não é número de NF do Bling)
      const nfDoBling = nf && /^\d+$/.test(p.nfNumber ?? '') ? nf : null
      if (!documento && nfDoBling && p.senderCnpj && Date.now() - (buscaNfTentadaEm.get(p.id) ?? 0) > REPETIR_BUSCA_NF_MS) {
        buscaNfTentadaEm.set(p.id, Date.now())
        documento = digitos(await documentoNaNf(nfDoBling, p.senderCnpj))
        if (!documento) console.log(`[Pendencias] ${p.id}: venda não achada no Bling (NF ${p.nfNumber ?? '—'}) — tenta de novo em 24h`)
      }
      if (!documento) continue
      await prisma.pendencia.update({
        where: { id: p.id },
        data: { clienteDocumento: documento, ...(p.orderId || !venda ? {} : { orderId: venda.id }) },
      })
      // notas desse cliente que entraram antes de a pendência ter o documento
      await ligarNotasRecentes({ id: p.id, tipo: p.tipo, clienteDocumento: documento, senderCnpj: p.senderCnpj })
      completadas++
    } catch (err) {
      // uma pendência com erro não impede as outras; ela tenta de novo na próxima rodada (ou em 24h, se foi ao Bling)
      console.error(`[Pendencias] Erro ao completar o documento da pendência ${p.id}:`, String(err))
    }
  }
  if (completadas > 0) console.log(`[Pendencias] ${completadas} pendência(s) completada(s) com o CPF/CNPJ do cliente`)
  return completadas
}

/** nota nova de devolução/envio ao cliente: liga à pendência aberta mais antiga do mesmo cliente, empresa e tipo */
export async function ligarNotaAPendencia(order: {
  id: string; orderNumber: string; tipoEnvio: TipoEnvio; naturezaOperacao: string | null
  recipientCnpj: string | null; senderCnpj: string | null
}): Promise<void> {
  const tipos = tiposDePendenciaDaNota(order.tipoEnvio, order.naturezaOperacao)
  const documento = digitos(order.recipientCnpj)
  if (tipos.length === 0 || !documento || !order.senderCnpj) return
  const doCliente = { status: { not: 'RESOLVIDA' as const }, clienteDocumento: documento, senderCnpj: digitos(order.senderCnpj) }
  // a pendência aberta pela equipe (cmvsync, ⋮ ou tela) vem antes da reclamação do ML: a reclamação costuma ser a mais
  // antiga (guarda a data de abertura no ML) e "roubaria" a nota da pendência que acompanha o caso
  const daEquipe = tipos.filter((t) => t !== 'RECLAMACAO_ML')
  const pendencia = (daEquipe.length ? await prisma.pendencia.findFirst({
    where: { ...doCliente, tipo: { in: daEquipe } }, orderBy: { createdAt: 'asc' }, select: { id: true, tipo: true },
  }) : null) ?? (tipos.includes('RECLAMACAO_ML') ? await prisma.pendencia.findFirst({
    where: { ...doCliente, tipo: 'RECLAMACAO_ML' }, orderBy: { createdAt: 'asc' }, select: { id: true, tipo: true },
  }) : null)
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
