import { auth, publicBaseUrl } from "./auth";
import type { Tenant } from "./tenant";

/**
 * Invitations and membership changes, written through Better Auth's database
 * adapter.
 *
 * Better Auth's organization plugin normally exposes these as HTTP endpoints
 * that expect a signed-in browser session. An MCP tool call carries the
 * connector's OAuth token instead, so the tools check the caller's admin role
 * from the tenant context and then use the plugin's adapter directly. The
 * invitee still accepts on a signed-in page of this server (see pages.ts).
 *
 * The company always comes from the resolved tenant, never from tool input.
 */

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type InvitationRole = "admin" | "member";

export type InvitationSummary = {
  id: string;
  email: string;
  role: string;
  organizationId: string;
  expiresAt: string;
  acceptUrl: string;
};

export type PendingInvitation = {
  id: string;
  email: string;
  role: string | null;
  organizationId: string;
  status: string;
  expiresAt: string | Date;
};

export type InvitationDetails = {
  id: string;
  email: string;
  role: string;
  organizationId: string;
  organizationName: string;
  status: string;
  expiresAt: Date;
};

export type RemovedMember = {
  userId: string;
  email: string;
  role: string;
};

/** A recoverable refusal or input problem the model can explain to the user. */
export class MemberToolError extends Error {}

function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function getAdapter() {
  const { adapter } = await auth.$context;
  return adapter;
}

function assertAdmin(tenant: Tenant, action: string): void {
  if (tenant.role !== "admin") {
    throw new MemberToolError(
      `Only an admin of this company can ${action} (403 Forbidden). Ask an admin to make you one.`,
    );
  }
}

function parseRoleList(role: string): string[] {
  return role
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Creates a pending invitation for `email` in the caller's company. The server
 * sends no email, so the return value includes the accept link the admin can
 * share by hand.
 */
export async function inviteMember(
  tenant: Tenant,
  rawEmail: string,
  role: InvitationRole,
): Promise<InvitationSummary> {
  assertAdmin(tenant, "invite members");
  const email = normaliseEmail(rawEmail);
  const adapter = await getAdapter();

  const existingUser = await adapter.findOne<{ id: string }>({
    model: "user",
    where: [{ field: "email", value: email }],
  });

  if (existingUser) {
    const membership = await adapter.findOne<{ id: string }>({
      model: "member",
      where: [
        { field: "organizationId", value: tenant.orgId },
        { field: "userId", value: existingUser.id },
      ],
    });
    if (membership) {
      throw new MemberToolError("That email is already a member of this company.");
    }
  }

  const pending = await adapter.findMany<PendingInvitation>({
    model: "invitation",
    where: [
      { field: "organizationId", value: tenant.orgId },
      { field: "email", value: email },
      { field: "status", value: "pending" },
    ],
    limit: 20,
  });

  if (pending.some((invitation) => new Date(invitation.expiresAt).getTime() > Date.now())) {
    throw new MemberToolError(
      "There is already a pending invitation for that email. Share the earlier link, or wait for it to expire.",
    );
  }

  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
  const invitation = await adapter.create<{
    id: string;
    email: string;
    role: string;
    organizationId: string;
    status: string;
    expiresAt: string | Date;
    createdAt: string | Date;
    inviterId: string;
  }>({
    model: "invitation",
    data: {
      organizationId: tenant.orgId,
      email,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(),
      inviterId: tenant.userId,
    },
  });

  const id = invitation.id;
  return {
    id,
    email: invitation.email,
    role: invitation.role,
    organizationId: invitation.organizationId,
    expiresAt: new Date(invitation.expiresAt).toISOString(),
    acceptUrl: `${publicBaseUrl()}/accept-invitation?id=${encodeURIComponent(id)}`,
  };
}

/**
 * Removes a member from the caller's company by email. The tenant resolver
 * re-checks membership on every request, so the removed person's existing
 * token stops working on their next call. Their sessions also lose this
 * company as the active one.
 */
export async function removeMember(tenant: Tenant, rawEmail: string): Promise<RemovedMember> {
  assertAdmin(tenant, "remove members");
  const email = normaliseEmail(rawEmail);
  const adapter = await getAdapter();

  const user = await adapter.findOne<{ id: string; email: string }>({
    model: "user",
    where: [{ field: "email", value: email }],
  });

  if (!user) {
    throw new MemberToolError("No member with that email is in this company.");
  }

  const member = await adapter.findOne<{ id: string; userId: string; role: string }>({
    model: "member",
    where: [
      { field: "organizationId", value: tenant.orgId },
      { field: "userId", value: user.id },
    ],
  });

  if (!member) {
    throw new MemberToolError("No member with that email is in this company.");
  }

  if (parseRoleList(member.role).includes("admin")) {
    const members = await adapter.findMany<{ id: string; role: string }>({
      model: "member",
      where: [{ field: "organizationId", value: tenant.orgId }],
      limit: 1000,
    });
    const admins = members.filter((entry) => parseRoleList(entry.role).includes("admin"));
    if (admins.length <= 1) {
      throw new MemberToolError(
        "You cannot remove the last admin of this company. Make another member an admin first.",
      );
    }
  }

  await adapter.delete({
    model: "member",
    where: [{ field: "id", value: member.id }],
  });

  await adapter.updateMany({
    model: "session",
    where: [
      { field: "userId", value: user.id },
      { field: "activeOrganizationId", value: tenant.orgId },
    ],
    update: { activeOrganizationId: null },
  });

  return { userId: user.id, email: user.email, role: member.role };
}

/**
 * Reads one invitation for the accept page. Returns null when it does not
 * exist, is not pending, or has expired.
 */
export async function findPendingInvitation(
  invitationId: string,
): Promise<InvitationDetails | null> {
  if (!invitationId) return null;

  const adapter = await getAdapter();
  const invitation = await adapter.findOne<PendingInvitation>({
    model: "invitation",
    where: [{ field: "id", value: invitationId }],
  });

  if (!invitation || invitation.status !== "pending") return null;

  const expiresAt = new Date(invitation.expiresAt);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) return null;

  const organization = await adapter.findOne<{ id: string; name: string }>({
    model: "organization",
    where: [{ field: "id", value: invitation.organizationId }],
  });

  if (!organization) return null;

  return {
    id: invitation.id,
    email: invitation.email,
    role: invitation.role ?? "member",
    organizationId: invitation.organizationId,
    organizationName: organization.name,
    status: invitation.status,
    expiresAt,
  };
}
