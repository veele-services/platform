import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  rpc: vi.fn(), storage: vi.fn(), send: vi.fn(),
  readiness: {} as unknown, readinessError: false, crmPrepared: 0,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: mock.rpc, storage: { from: mock.storage } }) }));
vi.mock("@/lib/env/server", () => ({ getServerEnv: () => ({
  ADMIN_API_SECRET: "FICTITIOUS-worker-secret-not-a-real-credential",
  NOTIFICATION_WORKER_LIMIT: 25, NOTIFICATION_WORKER_MAX_ATTEMPTS: 8,
  NOTIFICATION_WORKER_BASE_RETRY_SECONDS: 60, NOTIFICATION_WORKER_MAX_RETRY_SECONDS: 3600,
}) }));
vi.mock("@/lib/providers/sendgrid", () => ({ sendEmail: mock.send, SendGridDeliveryError: class extends Error {} }));
vi.mock("web-push", () => ({ default: { sendNotification: mock.send, setVapidDetails: vi.fn() } }));

import { POST } from "./route";

const emptyQueues = {
  ticketDeliveries: false, crmNotifications: false, notificationDeliveries: false,
  deferredMail: false, ticketScans: false, expiredTicketUploads: false, expiredSignatureUploads: false,
};
const gatedRpcs = [
  "ticket_delivery_claim", "crm_prepare_notifications", "notification_delivery_claim",
  "notification_deferred_mail", "ticket_scan_claim", "ticket_file_cleanup", "expired_work_order_signature_uploads",
];
const names = () => mock.rpc.mock.calls.map(([name]) => name);
function request(authorization = "Bearer FICTITIOUS-worker-secret-not-a-real-credential") {
  return new Request("http://127.0.0.1:3301/api/worker", { method: "POST", headers: { authorization } });
}
beforeEach(() => {
  vi.clearAllMocks();
  mock.readiness = { ...emptyQueues }; mock.readinessError = false; mock.crmPrepared = 0;
  mock.rpc.mockImplementation(async (name: string) => {
    if (name === "worker_queue_readiness") return mock.readinessError
      ? { data: null, error: { message: "PRIVATE-database-details" } }
      : { data: mock.readiness, error: null };
    let data: unknown;
    if (["claim_outbox", "ticket_delivery_claim", "notification_delivery_claim", "notification_deferred_mail", "ticket_scan_claim", "ticket_file_cleanup", "expired_work_order_signature_uploads"].includes(name)) data = [];
    else if (name === "crm_prepare_notifications") data = mock.crmPrepared;
    else if (name === "process_qualification_followup") data = { processed: 0, changed: 0 };
    else if (name === "process_contract_planning") data = { processed: 0, created: 0, failed: 0 };
    else if (name === "process_ticket_deadlines") data = { processed: 0 };
    else if (["process_live_planning", "notification_prepare_dossier", "process_object_reminders", "process_customer_reminders", "cockpit_maintenance", "cockpit_sla_maintenance", "cockpit_finance_maintenance", "cockpit_reports_maintenance"].includes(name)) data = 0;
    else throw new Error(`Unexpected RPC: ${name}`);
    return { data, error: null };
  });
});

describe("worker empty-queue polling", () => {
  it("runs all existing maintenance with 13 database calls instead of 19 on an idle turn", async () => {
    const response = await POST(request()), result = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(result).toMatchObject({ status: "ok", queueReadiness: "ok", claimed: 0, ticketScans: { claimed: 0 }, notificationDeliveries: { claimed: 0 } });
    expect(names()).toHaveLength(13);
    for (const name of gatedRpcs) expect(names()).not.toContain(name);
    expect(names()).toContain("process_live_planning");
    expect(names()).toContain("process_ticket_deadlines");
    expect(mock.send).not.toHaveBeenCalled(); expect(mock.storage).not.toHaveBeenCalled();
  });
  it.each(gatedRpcs)("polls the existing %s consumer when that queue can contain work", async name => {
    const keys = ["ticketDeliveries", "crmNotifications", "notificationDeliveries", "deferredMail", "ticketScans", "expiredTicketUploads", "expiredSignatureUploads"];
    mock.readiness = { ...emptyQueues, [keys[gatedRpcs.indexOf(name)]]: true };
    expect((await POST(request())).status).toBe(200);
    expect(names()).toContain(name);
  });
  it("consumes central deliveries created by CRM after the snapshot", async () => {
    mock.readiness = { ...emptyQueues, crmNotifications: true }; mock.crmPrepared = 2;
    const result = await (await POST(request())).json();
    expect(result.crmNotifications).toBe(2);
    expect(names().indexOf("notification_delivery_claim")).toBeGreaterThan(names().indexOf("crm_prepare_notifications"));
  });
  it("rechecks upload cleanup after scanning can release a lease", async () => {
    mock.readiness = { ...emptyQueues, ticketScans: true };
    await POST(request());
    expect(names().indexOf("ticket_file_cleanup")).toBeGreaterThan(names().indexOf("ticket_scan_claim"));
  });
  it.each([null, {}, { ...emptyQueues, ticketScans: "false" }])("uses the complete old polling flow if readiness is malformed: %o", async readiness => {
    mock.readiness = readiness;
    const response = await POST(request()), result = await response.json();
    expect(response.status).toBe(503); expect(result.queueReadiness).toBe("unavailable");
    expect(names()).toHaveLength(20);
    for (const name of gatedRpcs) expect(names()).toContain(name);
  });
  it("keeps processing work on a readiness RPC failure and reports degraded health without private details", async () => {
    mock.readinessError = true;
    const response = await POST(request()), result = await response.text();
    expect(response.status).toBe(503); expect(result).not.toContain("PRIVATE-");
    for (const name of gatedRpcs) expect(names()).toContain(name);
  });
  it("also falls back on a rejected transport request", async () => {
    const normal = mock.rpc.getMockImplementation()!;
    mock.rpc.mockImplementation((name: string) => name === "worker_queue_readiness" ? Promise.reject(new Error("PRIVATE-transport")) : normal(name));
    expect((await POST(request())).status).toBe(503);
    for (const name of gatedRpcs) expect(names()).toContain(name);
  });
  it("does not cache an empty snapshot across worker invocations", async () => {
    await POST(request()); mock.readiness = { ...emptyQueues, notificationDeliveries: true };
    await POST(request());
    expect(names().filter(name => name === "worker_queue_readiness")).toHaveLength(2);
    expect(names().filter(name => name === "notification_delivery_claim")).toHaveLength(1);
  });
  it("requires the existing worker secret before any database access", async () => {
    expect((await POST(request("Bearer FICTITIOUS-wrong-secret"))).status).toBe(401);
    expect(mock.rpc).not.toHaveBeenCalled();
  });
});
