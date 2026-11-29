import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Modal } from '../ui/Modal'
import { Spinner } from '../ui/Spinner'
import { pendenciasApi } from '../../lib/api'
import { PENDENCIA_TIPO_LABEL } from '../../lib/utils'
import type { Order, PendenciaTipo } from '../../types'

/** tipos que uma pessoa abre à mão (atraso e ocorrência o rastreio cria; reclamação vem do Mercado Livre) */
const TIPOS_MANUAIS: PendenciaTipo[] = ['ITEM_FALTANTE', 'ITEM_TROCADO', 'DEFEITO', 'DEVOLUCAO', 'OUTRO']

/**
 * Abre uma pendência de pós-venda direto do pedido (menu ⋮ da lista de Pedidos): cliente, NF, empresa e CPF/CNPJ vêm do
 * próprio pedido, e as notas de conserto/bonificação emitidas depois se ligam sozinhas (pedido do José, 29/11/2026).
 */
export function AbrirPendenciaModal({ order, onClose }: { order: Order; onClose: () => void }) {
  const qc = useQueryClient()
  const [tipo, setTipo] = useState<PendenciaTipo>('ITEM_FALTANTE')
  const [descricao, setDescricao] = useState('')
  const criar = useMutation({
    mutationFn: () => pendenciasApi.create({
      customerName: order.customerName,
      tipo,
      nfNumber: order.nfNumber ?? undefined,
      orderId: order.id,
      senderCnpj: order.senderCnpj ?? undefined,
      descricao: descricao.trim() || undefined,
    }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pendencias'] }),
  })

  return (
    <Modal open onClose={onClose} title={`Abrir pendência — NF ${order.nfNumber ?? '—'}`}>
      {criar.isSuccess ? (
        <div className="space-y-3 text-sm">
          <p className="alerta-ok px-3 py-2">Pendência criada para {order.customerName}.</p>
          <div className="flex justify-end gap-2">
            <Link to="/pendencias" className="btn-secondary">Ver em Pendências</Link>
            <button className="btn-primary" onClick={onClose}>Fechar</button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-slate-600">Cliente: <b>{order.customerName}</b></p>
          <div>
            <label className="label">Tipo</label>
            <select className="input" value={tipo} onChange={(e) => setTipo(e.target.value as PendenciaTipo)}>
              {TIPOS_MANUAIS.map((t) => <option key={t} value={t}>{PENDENCIA_TIPO_LABEL[t]}</option>)}
            </select>
          </div>
          <div>
            <label className="label">Observação</label>
            <textarea className="input" rows={3} maxLength={500} value={descricao} onChange={(e) => setDescricao(e.target.value)}
              placeholder="Ex.: foi o motor monofásico no lugar do trifásico" />
          </div>
          {criar.isError && <p className="alerta-erro">Erro ao criar a pendência. Tente de novo.</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={onClose}>Cancelar</button>
            <button className="btn-primary" disabled={criar.isPending} onClick={() => criar.mutate()}>
              {criar.isPending ? <Spinner className="h-4 w-4" /> : 'Abrir pendência'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  )
}
