import { notFound, redirect } from "next/navigation";
import { db } from "@/lib/db";
import { getSessionUserId } from "@/lib/session";
import { seesTeams } from "@/gateway/organizations/permissions";
import { TeamClient } from "./team-client";

export const dynamic = "force-dynamic";

export default async function TeamPage() {
  const userId = await getSessionUserId();
  if (!userId) redirect("/auth/login");
  if (!(await seesTeams(db, userId))) notFound();
  return <TeamClient />;
}
