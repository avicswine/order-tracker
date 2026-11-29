-- CreateEnum
CREATE TYPE "TipoEnvio" AS ENUM ('VENDA', 'DEVOLUCAO', 'ENVIO_CLIENTE');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN "tipoEnvio" "TipoEnvio" NOT NULL DEFAULT 'VENDA',
ADD COLUMN "naturezaOperacao" TEXT,
ADD COLUMN "cnpjRastreio" TEXT;

-- CreateIndex
CREATE INDEX "orders_tipoEnvio_status_idx" ON "orders"("tipoEnvio", "status");
