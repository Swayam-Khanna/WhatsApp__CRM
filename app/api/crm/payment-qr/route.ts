import { NextRequest } from "next/server";
import { generatePaymentQrBuffer } from "../../../../backend/lib/whatsapp.server.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/payment-qr?amount=708&orderNumber=PRJ19125566
 * Returns a real scannable PNG UPI QR code with 7650065690@upi (Neha Sharma)
 * and the exact order amount pre-filled.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const amountRaw = Number(searchParams.get("amount") || 0);
  const amountInr = Number.isFinite(amountRaw) && amountRaw > 0 ? amountRaw : 0;
  const orderNumber = searchParams.get("orderNumber") || undefined;

  const { buffer } = await generatePaymentQrBuffer({
    amountInr,
    orderNumber,
  });

  return new Response(new Uint8Array(buffer), {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=300",
    },
  });
}
