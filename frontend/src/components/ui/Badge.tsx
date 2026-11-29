import { STATUS_LABELS } from '../../lib/utils'
import { STATUS_TOM, TOM, TOM_OCORRENCIA, TOM_ENTREGUE_COM_OCORRENCIA, TOM_ATRASADO, seloTom, type Tom } from '../../lib/estilo'
import type { OrderStatus } from '../../types'

interface BadgeProps {
  status: OrderStatus
  hasOccurrence?: boolean
  lastTracking?: string | null
  /** devolução: o produto volta do cliente — os nomes dos status mudam */
  devolucao?: { semRastreio: boolean; parada: boolean }
}

/** nome e cor do status de uma devolução (o produto vem do cliente para nós) */
function seloDevolucao(status: OrderStatus, d: { semRastreio: boolean; parada: boolean }): { texto: string; tom: Tom; dica?: string } {
  if (status === 'DELIVERED') return { texto: 'Recebido', tom: STATUS_TOM.DELIVERED }
  if (status === 'IN_TRANSIT') return { texto: 'Coletado / em trânsito', tom: STATUS_TOM.IN_TRANSIT }
  if (status === 'CANCELLED') return { texto: 'Cancelada', tom: STATUS_TOM.CANCELLED }
  if (d.semRastreio) return { texto: 'Sem rastreio automático', tom: d.parada ? TOM_ATRASADO : 'cinza', dica: 'A transportadora não tem rastreio ligado ao painel: confira com ela' }
  if (d.parada) return { texto: 'Aguardando coleta', tom: TOM_ATRASADO, dica: 'Mais de 5 dias sem coleta' }
  return { texto: 'Aguardando coleta', tom: STATUS_TOM.PENDING }
}

// Classifica o tipo de ocorrência pelo texto do rastreio (label específico no badge)
function occurrenceLabel(text?: string | null): string {
  const t = (text ?? '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  if (t.includes('EXTRAVIO')) return 'Extravio Volume'
  if (t.includes('AVARIA')) return 'Avaria'
  if (t.includes('ROUBO') || t.includes('FURTO')) return 'Roubo/Furto'
  if (t.includes('DEVOLV') || t.includes('DEVOLUC')) return 'Devolução'
  if (t.includes('RECUSAD')) return 'Recusado'
  if (t.includes('AUSENTE')) return 'Destinatário Ausente'
  if (t.includes('ENDERECO')) return 'Endereço'
  return 'Ocorrência'
}

export function StatusBadge({ status, hasOccurrence, lastTracking, devolucao }: BadgeProps) {
  // Entregue, mas teve ocorrência no caminho → "Entregue" em âmbar (resolvido com problema)
  if (status === 'DELIVERED' && hasOccurrence) {
    return (
      <span className={seloTom(TOM_ENTREGUE_COM_OCORRENCIA)} title="Entregue após ocorrência no transporte">
        <span className={`selo-ponto ${TOM[TOM_ENTREGUE_COM_OCORRENCIA].ponto}`} />
        Entregue (c/ ocorrência)
      </span>
    )
  }

  // Ocorrência ativa (não entregue) → vermelho com o tipo
  if (hasOccurrence) {
    return (
      <span className={seloTom(TOM_OCORRENCIA)}>
        <span className={`selo-ponto ${TOM[TOM_OCORRENCIA].ponto}`} />
        {occurrenceLabel(lastTracking)}
      </span>
    )
  }

  if (devolucao) {
    const s = seloDevolucao(status, devolucao)
    return (
      <span className={seloTom(s.tom)} title={s.dica}>
        <span className={`selo-ponto ${TOM[s.tom].ponto}`} />
        {s.texto}
      </span>
    )
  }

  return (
    <span className={seloTom(STATUS_TOM[status])}>
      <span className={`selo-ponto ${TOM[STATUS_TOM[status]].ponto}`} />
      {STATUS_LABELS[status]}
    </span>
  )
}
