import "server-only";
import { z } from "zod";
import type { createAdminClient } from "@/lib/supabase/admin";

const readinessSchema = z.object({
  ticketDeliveries: z.boolean(),
  crmNotifications: z.boolean(),
  notificationDeliveries: z.boolean(),
  deferredMail: z.boolean(),
  ticketScans: z.boolean(),
  expiredTicketUploads: z.boolean(),
  expiredSignatureUploads: z.boolean(),
}).strict();

// Readiness is an optimization, never a lease or permission to send. A failed
// check must retain the old full polling behavior rather than lose queued work.
const fullPoll: z.infer<typeof readinessSchema> = {
  ticketDeliveries: true,
  crmNotifications: true,
  notificationDeliveries: true,
  deferredMail: true,
  ticketScans: true,
  expiredTicketUploads: true,
  expiredSignatureUploads: true,
};

export async function readWorkerQueueReadiness(db: ReturnType<typeof createAdminClient>) {
  try {
    const { data, error } = await db.rpc("worker_queue_readiness");
    const result = readinessSchema.safeParse(data);
    if (!error && result.success) return { queues: result.data, healthy: true };
  } catch {
    // Transport failures have the same conservative fallback as RPC errors.
  }
  return { queues: { ...fullPoll }, healthy: false };
}
