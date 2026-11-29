// Endereço do portal de rastreio que vai para o cliente (WhatsApp, e-mail, chat e envio do ML).
// Cada empresa tem o seu domínio (decisão do José, 29/11/2026): AGRO → rastreio.agrogranja.com.br,
// AVIC → rastreio.avicswine.com.br, e a EQUI usa o da AVIC.
// Os endereços vêm das variáveis PORTAL_URL_AVIC / PORTAL_URL_AGRO no Railway; sem elas (ou antes do
// HTTPS do domínio novo ficar pronto) vale o endereço atual do Railway, que continua funcionando.
const PORTAL_ATUAL = 'https://order-tracker-production-4189.up.railway.app/portal/'

export type EmpresaPortal = 'avic' | 'agro' | 'equi'

export function linkDoPortal(empresa: EmpresaPortal | null | undefined): string {
  const proprio = empresa === 'agro' ? process.env.PORTAL_URL_AGRO : process.env.PORTAL_URL_AVIC
  return proprio?.trim() || PORTAL_ATUAL
}
