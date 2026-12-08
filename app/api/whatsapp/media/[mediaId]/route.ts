import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";

export const dynamic = "force-dynamic";

const MEDIA_CACHE_DIR = path.join(process.cwd(), ".crm_data", "media_cache");

function sanitizeMediaId(raw: string): string | null {
  const trimmed = String(raw || "").trim();
  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(trimmed)) return null;
  return trimmed;
}

function sanitizeDownloadFilename(raw: string | null, fallbackId: string): string {
  const base = path.basename(String(raw || "")).replace(/[^a-zA-Z0-9._-]/g, "_");
  return base && base.length > 0 ? base.slice(0, 120) : `wa-media-${fallbackId}`;
}

/**
 * GET /api/whatsapp/media/[mediaId]
 * Streams WhatsApp media securely from local cache or Meta Cloud API.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  try {
    const { mediaId: rawMediaId } = await params;
    const mediaId = sanitizeMediaId(rawMediaId);
    if (!mediaId) {
      return NextResponse.json({ error: "Invalid Media ID" }, { status: 400 });
    }

    const { searchParams } = new URL(req.url);
    const forceDownload = searchParams.get("download") === "1";
    const downloadName = sanitizeDownloadFilename(searchParams.get("filename"), mediaId);
    const disposition = forceDownload ? `attachment; filename="${downloadName}"` : `inline; filename="${downloadName}"`;

    // 1. Serve from local media cache if available
    const binPath = path.join(MEDIA_CACHE_DIR, `${mediaId}.bin`);
    const metaPath = path.join(MEDIA_CACHE_DIR, `${mediaId}.meta.json`);
    if (fs.existsSync(binPath) && fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        const buf = fs.readFileSync(binPath);
        return new NextResponse(new Uint8Array(buf), {
          status: 200,
          headers: {
            "Content-Type": meta.mimeType || "application/octet-stream",
            "Content-Length": buf.byteLength.toString(),
            "Cache-Control": "private, max-age=86400",
            "Content-Disposition": disposition,
            "X-Content-Type-Options": "nosniff",
          },
        });
      } catch {}
    }

    const token = process.env.WHATSAPP_ACCESS_TOKEN;
    if (!token) {
      return NextResponse.json({ error: "WhatsApp access token not configured" }, { status: 500 });
    }

    // 2. Fetch media URL and mime type from Meta Graph API
    const metaRes = await fetch(`https://graph.facebook.com/v21.0/${mediaId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!metaRes.ok) {
      const errData = await metaRes.json().catch(() => ({}));
      return NextResponse.json(
        { error: errData.error?.message || "Failed to locate media on WhatsApp Cloud API" },
        { status: metaRes.status }
      );
    }

    const metaData = await metaRes.json();
    const mediaDownloadUrl = metaData.url;
    const mimeType = metaData.mime_type || "application/octet-stream";

    if (!mediaDownloadUrl) {
      return NextResponse.json({ error: "No download URL returned by Meta" }, { status: 404 });
    }

    // 3. Download binary buffer from Meta CDN (with 1 retry for transient failure)
    let mediaFileRes = await fetch(mediaDownloadUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!mediaFileRes.ok) {
      await new Promise((r) => setTimeout(r, 400));
      mediaFileRes = await fetch(mediaDownloadUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });
    }

    if (!mediaFileRes.ok) {
      return NextResponse.json(
        { error: "Failed to download media content from Meta CDN" },
        { status: mediaFileRes.status }
      );
    }

    const arrayBuffer = await mediaFileRes.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // 4. Persist securely to local media cache
    try {
      fs.mkdirSync(MEDIA_CACHE_DIR, { recursive: true });
      fs.writeFileSync(binPath, buffer);
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          mediaId,
          mimeType,
          size: buffer.byteLength,
          cachedAt: new Date().toISOString(),
        })
      );
    } catch {}

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": mimeType,
        "Content-Length": buffer.byteLength.toString(),
        "Cache-Control": "private, max-age=86400",
        "Content-Disposition": disposition,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error: any) {
    console.error("[WhatsApp Media Proxy] Exception:", error);
    return NextResponse.json(
      { error: error?.message || "Internal server error fetching media" },
      { status: 500 }
    );
  }
}
