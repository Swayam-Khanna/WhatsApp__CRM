
import { LeadsService } from "../../../../../backend/lib/leads.server.ts";

export const dynamic = "force-dynamic";

/**
 * POST /api/leads/:id/assignments
 * Assigns or reassigns lead owner.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await req.json();

    const ownerId = body.ownerId || null;
    const ownerName = body.ownerName || (ownerId ? "Sales Agent" : null);
    const actorName = body.actorName || "Admin";

    const updated = await LeadsService.assignLead(id, ownerId, ownerName, actorName);

    if (ownerId) {
      try {
        const { emitCrmNotification } = await import("../../../../../backend/lib/notifications.server.ts");
        emitCrmNotification({
          eventKey: `lead_assigned:${id}:${ownerId}`,
          type: "lead_assigned",
          category: "leads",
          title: "Lead Assigned",
          message: `${(updated as any)?.contactName || "Lead"} assigned to ${ownerName || "Agent"}.`,
          actionLabel: "Open Leads",
          targetTab: "leads",
          leadId: id,
          assignedToUserId: ownerId,
        });
      } catch {}
    }

    return Response.json({
      success: true,
      lead: updated,
      message: ownerId ? `Assigned to ${ownerName}` : "Lead moved to unassigned queue",
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err.message || "Failed to update assignment" },
      { status: 400 }
    );
  }
}
