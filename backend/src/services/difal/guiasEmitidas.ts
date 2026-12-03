/**
 * Registro das guias emitidas (aba "O que já pagamos"): o que foi gerado, o que o portal aceitou, o que o José
 * marcou como pago e alertas de pagamento em dobro ou esquecido. Aprovado pelo José em 20/11/2026.
 * O sistema não sabe sozinho se a guia foi paga (o pagamento é no banco): o José marca, com a data.
 */
import type { PrismaClient } from '@prisma/client'
import { lerResultadoLote } from './portalGnre'
import { prazoDoDifal, mlRecolheDifal, UFS_COM_COBRANCA, guiaDaNota, guiaDoPainelNaoPagavel, guiaVencida, notaPodeVoltarAFila, JANELA_ML_DIAS } from './guias'
import { dataBR, somarDias } from '../separacao/datas'

/** guia aceita há mais que isso e não marcada como paga entra no alerta */
const DIAS_ALERTA_SEM_PAGAMENTO = 3

export interface GuiaEmitida {
  id: string
  empresa: string
  nfNumero: string
  clienteNome: string
  clienteUf: string
  estadoComCobranca: boolean
  canal: string | null
  ml: boolean
  mlLogistica: string | null
  mlOrderId: string | null
  valorNota: number
  difalCalculado: number
  calculoDetalhe: unknown
  itens: unknown
  emitidaEm: Date
  loteId: string
  ambiente: string | null
  /** dia (Brasília) em que a guia foi gerada */
  geradaEm: string
  enviadaEm: Date | null
  /** situação da guia no portal: 0 processada, 1/2 invalidada, 3 erro de comunicação, 4 pendente; null = sem resultado */
  situacaoPortal: string | null
  linhaDigitavel: string | null
  /** código de barras de 44 dígitos (vai no arquivo de pagamento do Sicredi) */
  codigoBarras: string | null
  /** valor da guia como o portal emitiu (é o que está no código de barras) */
  valorGuia: number | null
  /** último dia para pagar a guia (AAAA-MM-DD), como o portal devolveu */
  dataLimitePagamento: string | null
  /** arquivo de pagamento do Sicredi em que a guia já entrou */
  arquivoPagamento: { id: string; nome: string; criadoEm: Date } | null
  /** gerada depois do prazo legal: saiu só com o imposto, sem multa e juros */
  atrasada: boolean
  pagaEm: string | null
  valorPago: number | null
  comprovanteMlEnviadoEm: Date | null
}

export interface AlertaGuias {
  tipo: 'dobro' | 'sem_pagamento'
  texto: string
}

export async function listarGuiasEmitidas(prisma: PrismaClient): Promise<{ guias: GuiaEmitida[]; alertas: AlertaGuias[] }> {
  const [notas, lotes, arquivos] = await Promise.all([
    prisma.difalNota.findMany({ where: { guiaLoteId: { not: null } }, orderBy: { guiaGeradaEm: 'desc' } }),
    prisma.difalLoteGnre.findMany({ select: { id: true, empresa: true, ambiente: true, enviadoEm: true, resultadoXml: true } }),
    prisma.difalArquivoPagamento.findMany({ select: { id: true, nome: true, criadoEm: true } }),
  ])
  const arquivoPorId = new Map(arquivos.map((a) => [a.id, { id: a.id, nome: a.nome, criadoEm: a.criadoEm }]))
  const resultado = new Map(lotes.map((l) => [l.id, { ...l, guias: l.resultadoXml ? lerResultadoLote(l.resultadoXml).guias : [] }]))

  const guias: GuiaEmitida[] = notas.map((n) => {
    const lote = resultado.get(n.guiaLoteId!)
    const id = n.nfNumero.replace(/\D/g, '').slice(-10) // mesmo identificadorGuia da montagem do lote
    const g = lote?.guias.find((x) => x.identificadorGuia === id)
    const geradaEm = dataBR(n.guiaGeradaEm ?? new Date())
    const ml = mlRecolheDifal(n)
    return {
      id: n.id, empresa: n.empresa, nfNumero: n.nfNumero, clienteNome: n.clienteNome, clienteUf: n.clienteUf,
      estadoComCobranca: UFS_COM_COBRANCA.includes(n.clienteUf), canal: n.canalNome, ml, mlLogistica: n.mlLogistica,
      mlOrderId: n.mlOrderId, valorNota: n.valorNota, difalCalculado: n.difalCalculado, calculoDetalhe: n.calculoDetalhe, itens: n.itens,
      emitidaEm: n.emitidaEm, loteId: n.guiaLoteId!, ambiente: lote?.ambiente ?? null, geradaEm,
      enviadaEm: lote?.enviadoEm ?? null, situacaoPortal: g?.situacaoGuia ?? null, linhaDigitavel: g?.linhaDigitavel ?? null,
      codigoBarras: g?.codigoBarras ?? null, valorGuia: g?.valorGNRE ? Number(g.valorGNRE) : null, dataLimitePagamento: g?.dataLimitePagamento ?? null,
      arquivoPagamento: n.arquivoPagamentoId ? arquivoPorId.get(n.arquivoPagamentoId) ?? null : null,
      atrasada: prazoDoDifal(n.emitidaEm) < geradaEm,
      pagaEm: n.guiaPagaEm ? dataBR(n.guiaPagaEm) : null, valorPago: n.difalPagoGuia,
      comprovanteMlEnviadoEm: n.comprovanteMlEnviadoEm,
    }
  })

  const alertas: AlertaGuias[] = []
  // mesma nota com mais de uma guia aceita pelo portal, em qualquer lote de PRODUÇÃO (guia de teste não é paga:
  // a mesma NF testada e depois emitida de verdade não é dobro). A guia VENCIDA de nota devolvida à fila ("Gerar guia
  // nova") não conta como dobro, mas avisa até a nota ser marcada como paga: confira no extrato que a antiga não foi paga.
  const hoje = dataBR()
  const idGuia = (n: { nfNumero: string }) => n.nfNumero.replace(/\D/g, '').slice(-10) // identificadorGuia do lote
  const notaNoLote = new Set(notas.map((n) => `${n.guiaLoteId}|${idGuia(n)}`))
  const notaPaga = new Set(notas.filter((n) => n.guiaPagaEm).map((n) => `${n.empresa}|${idGuia(n)}`))
  const aceitas = new Map<string, string[]>()
  for (const l of resultado.values()) {
    if (l.ambiente !== 'producao') continue
    for (const g of l.guias) {
      if (g.situacaoGuia !== '0' || !g.identificadorGuia) continue
      if (!notaNoLote.has(`${l.id}|${g.identificadorGuia}`) && guiaVencida(g, hoje)) {
        if (!notaPaga.has(`${l.empresa}|${g.identificadorGuia}`)) {
          alertas.push({ tipo: 'dobro', texto: `${l.empresa} NF ${g.identificadorGuia}: a guia do lote ${l.id} venceu e foi trocada; antes de pagar a nova, confira no extrato que a antiga não foi paga` })
        }
        continue
      }
      const chave = `${l.empresa} NF ${g.identificadorGuia}`
      aceitas.set(chave, [...(aceitas.get(chave) ?? []), l.id])
    }
  }
  for (const [chave, ids] of aceitas) {
    if (ids.length > 1) alertas.push({ tipo: 'dobro', texto: `${chave}: ${ids.length} guias aceitas pelo portal (lotes ${ids.join(', ')})` })
  }
  const limite = somarDias(dataBR(), -DIAS_ALERTA_SEM_PAGAMENTO)
  const esquecidas = guias.filter((g) => g.ambiente === 'producao' && g.situacaoPortal === '0' && !g.pagaEm && g.geradaEm < limite)
  if (esquecidas.length) {
    alertas.push({
      tipo: 'sem_pagamento',
      texto: `${esquecidas.length} guia(s) aceita(s) há mais de ${DIAS_ALERTA_SEM_PAGAMENTO} dias e não marcada(s) como paga(s): ${esquecidas.slice(0, 8).map((g) => `${g.empresa} NF ${g.nfNumero}`).join(', ')}${esquecidas.length > 8 ? '…' : ''}`,
    })
  }
  return { guias, alertas }
}

/**
 * Marca (data AAAA-MM-DD) ou desmarca (null) guias como pagas. Só notas com guia gerada; marcar vale só para guia
 * aceita pelo portal em PRODUÇÃO (guia recusada ou de teste não tem como ser paga), põe a situação PAGO (sai do
 * "a pagar" do topo) e grava o valor pago = DIFAL calculado; desmarcar volta para PENDENTE.
 * Devolve quantas foram gravadas e quantas foram recusadas por não serem guia aceita em produção.
 */
export async function marcarGuiasPagas(prisma: PrismaClient, ids: string[], data: string | null): Promise<{ notas: number; recusadas: number }> {
  if (data !== null && !/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new Error('data de pagamento deve estar em AAAA-MM-DD')
  let validos = ids
  if (data !== null) {
    const pagaveis = new Set((await listarGuiasEmitidas(prisma)).guias.filter((g) => g.ambiente === 'producao' && g.situacaoPortal === '0').map((g) => g.id))
    validos = ids.filter((id) => pagaveis.has(id))
  }
  const notas = await prisma.difalNota.findMany({ where: { id: { in: validos }, guiaLoteId: { not: null } }, select: { id: true, difalCalculado: true, situacao: true } })
  for (const n of notas) {
    await prisma.difalNota.update({
      where: { id: n.id },
      data: data
        ? { guiaPagaEm: new Date(`${data}T12:00:00Z`), difalPagoGuia: n.difalCalculado, situacao: 'PAGO' }
        : { guiaPagaEm: null, difalPagoGuia: null, ...(n.situacao === 'PAGO' && { situacao: 'PENDENTE' as const }) },
    })
  }
  return { notas: notas.length, recusadas: ids.length - notas.length }
}

/**
 * Devolve UMA nota à fila de guias para gerar outra (tela Emitidas, pedido do José em 02/12/2026), quando a guia dela
 * não pode ser paga: lote recusado inteiro pelo portal, guia invalidada ou com erro sem código de barras, ou guia
 * aceita que venceu sem ser paga. Nunca devolve nota marcada como paga, com comprovante no ML ou em arquivo de
 * pagamento do Sicredi (o banco pode ter pago): gerar outra guia aí seria pagamento em dobro.
 */
export async function devolverNotaAFila(prisma: PrismaClient, id: string): Promise<void> {
  const n = await prisma.difalNota.findUnique({ where: { id } })
  if (!n) throw new Error('nota não encontrada')
  if (!n.guiaLoteId) throw new Error(`a NF ${n.nfNumero} já está na fila`)
  if (n.guiaPagaEm) throw new Error(`a NF ${n.nfNumero} está marcada como paga; se não foi paga, desmarque antes`)
  if (n.comprovanteMlEnviadoEm) throw new Error(`a NF ${n.nfNumero} já teve o comprovante enviado ao ML`)
  if (n.arquivoPagamentoId) {
    throw new Error(`a guia da NF ${n.nfNumero} está num arquivo de pagamento do Sicredi: confira no banco se não foi paga e tire do arquivo antes`)
  }
  const lote = await prisma.difalLoteGnre.findUnique({ where: { id: n.guiaLoteId }, select: { situacaoCodigo: true, resultadoXml: true } })
  if (!guiaDoPainelNaoPagavel(lote, guiaDaNota(n, lote?.resultadoXml), dataBR())) {
    throw new Error(`a guia da NF ${n.nfNumero} ainda pode ser paga (ou o lote não foi consultado): não dá para gerar outra`)
  }
  if (!notaPodeVoltarAFila(n, dataBR())) {
    throw new Error(`a NF ${n.nfNumero} não pode entrar em lote novo (venda do ML com mais de ${JANELA_ML_DIAS} dias, nota antiga ou o ML recolhe): pague pelo site da GNRE e use "Pago por fora"`)
  }
  // o filtro repete as travas: se alguém marcou como paga no meio do caminho, não devolve
  const r = await prisma.difalNota.updateMany({
    where: { id, guiaLoteId: n.guiaLoteId, guiaPagaEm: null, comprovanteMlEnviadoEm: null, arquivoPagamentoId: null },
    data: { guiaGeradaEm: null, guiaLoteId: null },
  })
  if (r.count === 0) throw new Error(`a NF ${n.nfNumero} mudou enquanto devolvia: atualize a tela`)
}

/**
 * Guia paga por fora do painel (gerada no site da GNRE ou da Sefaz e paga no banco) para nota cuja guia do painel não
 * tem como ser paga (lote recusado inteiro, guia invalidada, com erro sem código de barras ou vencida). Grava a data e
 * o valor pago de verdade, que pode ter multa e juros (5 notas da AGRO pagas assim em 02/12/2026).
 */
export async function marcarPagaPorFora(prisma: PrismaClient, id: string, data: string, valor: number): Promise<void> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new Error('data de pagamento deve estar em AAAA-MM-DD')
  if (!(valor > 0)) throw new Error('informe o valor pago')
  const n = await prisma.difalNota.findUnique({ where: { id }, select: { nfNumero: true, guiaLoteId: true, guiaPagaEm: true } })
  if (!n) throw new Error('nota não encontrada')
  if (!n.guiaLoteId) throw new Error(`a NF ${n.nfNumero} não tem guia gerada no painel`)
  if (n.guiaPagaEm) throw new Error(`a NF ${n.nfNumero} já está marcada como paga`)
  const lote = await prisma.difalLoteGnre.findUnique({ where: { id: n.guiaLoteId }, select: { situacaoCodigo: true, resultadoXml: true } })
  if (!guiaDoPainelNaoPagavel(lote, guiaDaNota(n, lote?.resultadoXml), dataBR())) {
    throw new Error(`a guia do painel da NF ${n.nfNumero} pode ser paga (ou o lote não foi consultado): use a caixinha "Marcar como paga"`)
  }
  // o filtro repete as travas: nota devolvida à fila ou marcada no meio do caminho não é gravada; divergente
  // (cancelada?) se confere antes
  const r = await prisma.difalNota.updateMany({
    where: { id, guiaLoteId: n.guiaLoteId, guiaPagaEm: null, situacao: { not: 'DIVERGENTE' } },
    data: { guiaPagaEm: new Date(`${data}T12:00:00Z`), difalPagoGuia: Math.round(valor * 100) / 100, situacao: 'PAGO' },
  })
  if (r.count === 0) throw new Error(`a NF ${n.nfNumero} mudou ou está divergente (cancelada?): atualize a tela e confira`)
}
